import assert from "node:assert/strict";
import { chmodSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { IncomingMessage } from "node:http";
import type { ServerResponse } from "node:http";
import { Socket } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { putByPerson, shelfRoot } from "../src/project/files.ts";
import { appendEvents } from "../src/project/store.ts";
import { memoryDir, writeByPerson } from "../src/project/memory.ts";
import type { WebConfig } from "../src/project/web/config.ts";
import { createWebHandler } from "../src/project/web/server.ts";
import { projectBox } from "./project-helpers.ts";

const config: WebConfig = {
  owner: "me@example.com",
  host: "hub.tail0000.ts.net",
  httpsPort: 443,
  port: 0,
  notify: { ntfy: null },
};

async function fixture(t: TestContext) {
  const box = projectBox();
  t.after(box.cleanup);
  const handle = await createWebHandler(box.dir, config);
  const get = (path: string, authenticated = true) =>
    new Promise<{ status: number; json: unknown }>((resolve, reject) => {
      const req = new IncomingMessage(new Socket());
      req.method = "GET";
      req.url = `/api/p/demo/${path}`;
      req.headers = { host: config.host };
      if (authenticated) req.headers["tailscale-user-login"] = config.owner;
      let status = 0;
      const res: Pick<ServerResponse, "headersSent"> & {
        writeHead: (code: number) => void;
        end: (body: string) => void;
      } = {
        headersSent: false,
        writeHead(code) {
          status = code;
        },
        end(body) {
          try {
            resolve({ status, json: JSON.parse(body) as unknown });
          } catch (error) {
            reject(error);
          }
        },
      };
      handle(req, res as ServerResponse);
    });
  const put = (path: string, data: string | Buffer) => {
    const source = join(box.root, "source");
    writeFileSync(source, data, { mode: 0o600 });
    putByPerson(box.dir, "demo", path, source);
  };
  return { dir: box.dir, get, put };
}

test("the memory topic endpoint returns the body without the source header", async (t) => {
  const { dir, get } = await fixture(t);
  const body = "# Routing\n\nルートの記憶。\n";
  const applied = writeByPerson(dir, "demo", { topic: "routing", op: "replace", text: body });
  assert.deepEqual(await get("memory"), {
    status: 200,
    json: { topics: [{ topic: "routing", description: "Routing", at: applied.at }] },
  });
  const topics = join(memoryDir(dir, "demo"), "topics");
  symlinkSync(join(topics, "routing.md"), join(topics, "linked.md"));

  const result = await get("memory/routing");
  assert.equal(result.status, 200);
  const { version, ...detail } = result.json as { version: string };
  assert.match(version, /^[a-f0-9]{64}$/);
  assert.deepEqual(detail, { topic: "routing", body, proposals: [], cards: [] });
  assert.equal((await get("memory/missing")).status, 404);
  for (const slug of ["../etc", "..%2fetc", "%2e%2e/etc", "%2e%2e", "Bad_Slug", "linked"]) {
    assert.equal((await get(`memory/${slug}`)).status, 400, slug);
  }
  assert.equal((await get("memory/routing", false)).status, 403);
});

test("the shelf endpoint returns an authenticated text preview and rejects invalid paths", async (t) => {
  const { dir, get, put } = await fixture(t);
  const path = "human/notes/spec.md";
  const text = "仕様書\n";
  assert.equal((await get(`files/${path}`)).status, 404);
  put("notes/spec.md", text);
  assert.deepEqual(await get("files"), {
    status: 200,
    json: { files: [{ path, bytes: Buffer.byteLength(text), at: null, thread: "human" }] },
  });
  const file = {
    status: 200,
    json: { path, text, bytes: Buffer.byteLength(text), truncated: false, binary: false },
  };
  assert.deepEqual(await get(`files/${path}`), file);
  assert.deepEqual(await get("files/human/notes/%73pec.md?preview=1"), file);
  assert.equal((await get(`files/${path}`, false)).status, 403);
  assert.equal((await get("files/human/notes/missing.md")).status, 404);
  for (const invalid of [
    "human/notes/../notes/spec.md",
    "human/notes/%2e%2e/notes/spec.md",
    "human/notes%2fspec.md",
    "human/notes%5cspec.md",
    "human//notes/spec.md",
    "other/notes/spec.md",
    "t-ABCDEF01/notes/spec.md",
  ]) {
    assert.deepEqual(
      await get(`files/${invalid}`),
      { status: 400, json: { error: "Invalid shelf path" } },
      invalid,
    );
  }

  const thread = join(shelfRoot(dir, "demo"), "t-0123abcd");
  mkdirSync(thread, { mode: 0o700 });
  writeFileSync(join(thread, "note.md"), "", { mode: 0o600 });
  assert.deepEqual(await get("files/t-0123abcd/note.md"), {
    status: 200,
    json: { path: "t-0123abcd/note.md", text: "", bytes: 0, truncated: false, binary: false },
  });
});

test("the shelf endpoint rejects symlinks, unsafe modes and non-files", async (t) => {
  const { dir, get, put } = await fixture(t);
  put("notes/spec.md", "contents");
  const root = shelfRoot(dir, "demo");
  const human = join(root, "human");
  symlinkSync(join(human, "notes", "spec.md"), join(human, "linked.md"));
  symlinkSync(join(human, "notes"), join(human, "linked-dir"));
  const publicFile = join(human, "public.md");
  writeFileSync(publicFile, "private", { mode: 0o600 });
  chmodSync(publicFile, 0o644);

  for (const path of [
    "linked.md",
    "linked-dir/spec.md",
    "public.md",
    "notes",
    "public.md/spec.md",
  ]) {
    assert.equal((await get(`files/human/${path}`)).status, 400, path);
  }
  const movedRoot = `${root}-moved`;
  renameSync(root, movedRoot);
  symlinkSync(movedRoot, root);
  assert.equal((await get("files/human/notes/spec.md")).status, 400);
});

test("the shelf endpoint caps previews at a UTF-8 boundary and marks binary files", async (t) => {
  const { get, put } = await fixture(t);
  const limit = 256 * 1024;
  const prefix = "a".repeat(limit - 1);
  const text = `${prefix}続き`;
  put("long.txt", text);
  assert.deepEqual(await get("files/human/long.txt"), {
    status: 200,
    json: {
      path: "human/long.txt",
      text: prefix,
      bytes: Buffer.byteLength(text),
      truncated: true,
      binary: false,
    },
  });
  put("binary.dat", Buffer.from([0x61, 0x00, 0x62]));
  assert.deepEqual(await get("files/human/binary.dat"), {
    status: 200,
    json: { path: "human/binary.dat", text: null, bytes: 3, truncated: false, binary: true },
  });
});

test("the shelf list carries the last file.put time and the owner of each file", async (t) => {
  const { dir, get } = await fixture(t);
  const source = join(dir, "..", "shelf-source");
  writeFileSync(source, "一行\n", { mode: 0o600 });
  const [event] = appendEvents(dir, "demo", () => [
    putByPerson(dir, "demo", "notes/plan.md", source),
  ]);
  assert.deepEqual(await get("files"), {
    status: 200,
    json: {
      files: [
        {
          path: "human/notes/plan.md",
          bytes: Buffer.byteLength("一行\n"),
          at: event!.at,
          thread: "human",
        },
      ],
    },
  });
});
