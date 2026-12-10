import assert from "node:assert/strict";
import { symlinkSync, writeFileSync } from "node:fs";
import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { append } from "../src/project/store.ts";
import { FILE_BYTES, putByPerson, shelfRoot } from "../src/project/files.ts";
import { createWebHandler } from "../src/project/web/server.ts";
import { projectBox } from "./project-helpers.ts";

async function fixture(t: TestContext) {
  const box = projectBox();
  t.after(box.cleanup);
  const handler = await createWebHandler(box.dir, {
    owner: "me",
    host: "hub.test",
    httpsPort: 443,
    port: 0,
    notify: { ntfy: null },
  });
  const call = (path: string, body?: object, headers = {}) =>
    new Promise<{
      status: number;
      headers: Record<string, string>;
      bytes: Buffer;
      json: Record<string, any>;
    }>((resolve) => {
      const raw = Buffer.isBuffer(body);
      const req = Object.assign(new IncomingMessage(new Socket()), {
        method: body === undefined ? "GET" : "POST",
        url: "/api/p/demo/" + path,
        headers: {
          host: "hub.test",
          origin: "https://hub.test",
          "tailscale-user-login": "me",
          "content-type": raw ? "application/octet-stream" : "application/json",
          ...headers,
        },
      });
      if (body !== undefined) req.push(raw ? body : Buffer.from(JSON.stringify(body)));
      req.push(null);
      let status = 0;
      let responseHeaders: Record<string, string> = {};
      handler(req, {
        writeHead(code: number, values: Record<string, string>) {
          status = code;
          responseHeaders = values;
        },
        end(data: string | Buffer) {
          resolve({
            status,
            headers: responseHeaders,
            bytes: Buffer.from(data),
            json: typeof data === "string" ? JSON.parse(data) : {},
          });
        },
      } as ServerResponse);
    });
  return { box, call };
}

test("raw and shelf selections survive promotion, paging, withdrawal and resend", async (t) => {
  const { box, call } = await fixture(t);
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  const upload = await call("attachments/upload?name=..%2Fnote%20A.png", png);
  assert.equal(upload.status, 200);
  assert.equal(upload.json.attachment.name, "note_A.png");
  assert.deepEqual((await call("files")).json.files, []);
  const source = join(box.root, "source");
  writeFileSync(source, "first");
  putByPerson(box.dir, "demo", "file.txt", source);
  const copy = await call("attachments/copy", { path: "human/file.txt" });
  assert.equal(copy.status, 200);
  writeFileSync(source, "second");
  putByPerson(box.dir, "demo", "file.txt", source);
  const replyTo = (await call("say", { text: "前の発言" })).json.seq;
  const sent = await call("say", {
    text: "",
    replyTo,
    attachments: [upload.json.attachment.id, copy.json.attachment.id],
  });
  assert.equal(sent.status, 200);
  const route = "threads/coord/messages/" + sent.json.seq;
  const refs = (await call(route)).json.message.attachments;
  assert.equal(refs.length, 2);
  assert.deepEqual(refs[0], {
    ...upload.json.attachment,
    id: "human/att/" + upload.json.attachment.sha256 + "/note_A.png",
  });
  assert.equal((await call("shelf/" + refs[1].id)).bytes.toString(), "first");
  const image = await call("shelf/" + refs[0].id);
  assert.deepEqual(image.bytes, png);
  assert.equal(image.headers["content-type"], "image/png");
  assert.match(image.headers["content-disposition"]!, /^inline/);
  assert.deepEqual((await call(route + "/promote", {})).json.message.attachments, refs);
  const page = await call("threads/coord?limit=1");
  assert.deepEqual(page.json.events[0].attachments, refs);
  const draft = (await call(route + "/withdraw", {})).json.draft;
  assert.deepEqual(draft, {
    thread: "coord",
    text: "",
    replyTo,
    attachments: refs.map((r: { id: string }) => r.id),
  });
  const delta = await call("threads/coord/events?afterSeq=" + page.json.cursor);
  assert.equal(delta.json.queueUpdates[0].deliveryState, "withdrawn");
  assert.deepEqual(delta.json.queueUpdates[0].attachments, refs);
  const resend = await call("say", draft);
  assert.deepEqual(
    (await call("threads/coord/messages/" + resend.json.seq)).json.message.attachments,
    refs,
  );
});

test("both routes reject unsafe shelf descriptors and non-raster content downloads", async (t) => {
  const { box, call } = await fixture(t);
  const src = join(box.root, "local-file");
  writeFileSync(src, "payload");
  putByPerson(box.dir, "demo", "safe.txt", src);
  const root = shelfRoot(box.dir, "demo");
  symlinkSync(src, join(root, "human", "link"));
  symlinkSync(join(root, "human"), join(root, "human", "alias"));
  for (const path of ["human/../safe.txt", "human/link", "human/alias/safe.txt", src]) {
    assert.equal((await call("attachments/copy", { path })).status, 400);
    assert.equal((await call("shelf/" + path)).status, 400);
  }
  assert.equal((await call("shelf/human%2fsafe.txt")).status, 400);
  for (const [name, content] of [
    ["x.png", "<html>"],
    ["x.html", "hello"],
    ["x.svg", "<svg/>"],
    ["x.pdf", "%PDF-"],
    ["x.gif", "GIFxxx"],
    ["x.webp", "RIFFxxxxHTML"],
  ]) {
    writeFileSync(src, content!);
    putByPerson(box.dir, "demo", name!, src);
    const download = await call("shelf/human/" + name);
    assert.equal(download.status, 200);
    assert.equal(download.headers["content-type"], "application/octet-stream");
    assert.match(download.headers["content-disposition"]!, /^attachment/);
    assert.equal(download.headers["x-content-type-options"], "nosniff");
    assert.match(download.headers["content-security-policy"]!, /sandbox/);
  }
  assert.equal(
    (await call("attachments/upload?name=a", Buffer.alloc(1), { origin: "https://bad" })).status,
    403,
  );
  assert.equal(
    (
      await call(
        "attachments/copy",
        { path: "human/safe.txt" },
        { "tailscale-user-login": "other" },
      )
    ).status,
    403,
  );
  assert.equal((await call("attachments/upload?name=a", Buffer.alloc(FILE_BYTES + 1))).status, 400);
  assert.equal(
    (await call("say", { text: "x", attachments: ["a", "b", "c", "d", "e"] })).status,
    400,
  );
  assert.equal((await call("say", { text: "x", attachments: ["human/safe.txt"] })).status, 400);
});

test("a worker send accepts its restored attachment-only draft with no reply target", async (t) => {
  const { call, box } = await fixture(t);
  const thread = "t-12345678";
  append(box.dir, "demo", {
    kind: "thread.created",
    origin: "hub",
    thread,
    role: "thread",
    title: "recipient",
    agent: "codex",
    mode: "read-only",
  });
  const upload = await call(
    "attachments/upload?name=" + encodeURIComponent("資料.txt"),
    Buffer.alloc(0),
  );
  assert.equal(upload.json.attachment.name, "資料.txt");
  const route = "threads/" + thread;
  const sent = await call(route + "/send", { text: "", attachments: [upload.json.attachment.id] });
  assert.equal(sent.status, 200);
  const result = await call(route + "/messages/" + sent.json.seq + "/withdraw", {});
  assert.equal(result.json.draft.replyTo, null);
  const resource = result.json.draft.attachments[0].split("/").map(encodeURIComponent).join("/");
  const download = await call("shelf/" + resource);
  assert.equal(download.status, 200);
  assert.ok(
    download.headers["content-disposition"]!.includes(
      "filename*=UTF-8''" + encodeURIComponent("資料.txt"),
    ),
  );
  const resend = await call(route + "/send", result.json.draft);
  assert.equal(resend.status, 200);
  assert.deepEqual(
    (await call(route + "?limit=1")).json.events[0].attachments,
    result.json.message.attachments,
  );
});
