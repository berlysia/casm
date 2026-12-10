import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { test } from "node:test";
import { append } from "../src/project/store.ts";
import { createWebHandler } from "../src/project/web/server.ts";
import { projectBox } from "./project-helpers.ts";

const config = { owner: "me", host: "hub.test", port: 0, httpsPort: 443, notify: { ntfy: null } };
test("queue API preserves cursor identity, restoration data, authentication and SSE updates", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const handler = await createWebHandler(box.dir, config);
  const headers = {
    host: config.host,
    origin: "https://hub.test",
    "content-type": "application/json",
    "tailscale-user-login": config.owner,
  };
  const path = "/api/p/demo/threads/coord";
  const call = (suffix: string, post = false, overrides = {}) =>
    new Promise<{ status: number; data: Record<string, any> }>((resolve) => {
      const req = Object.assign(new IncomingMessage(new Socket()), {
        url: path + suffix,
        method: post ? "POST" : "GET",
        headers: { ...headers, ...overrides },
      });
      if (post) req.push(Buffer.from("{}"));
      req.push(null);
      let status = 0;
      handler(req, {
        writeHead(code: number) {
          status = code;
        },
        end(body: string) {
          resolve({ status, data: JSON.parse(body) });
        },
      } as ServerResponse);
    });
  const add = (text: string) =>
    append(box.dir, "demo", { kind: "message", thread: "coord", origin: "human", text });
  const base = add("first");
  const msg = append(box.dir, "demo", {
    kind: "message",
    thread: "coord",
    origin: "agent",
    vouched: true,
    from: "codex",
    text: "draft",
    replyTo: base.seq,
  });
  const url = "/messages/" + msg.seq;
  assert.equal((await call(url + "/withdraw", true, { origin: "https://other.test" })).status, 403);
  assert.equal(
    (await call(url + "/promote", true, { "tailscale-user-login": "other" })).status,
    403,
  );
  const promotion = await call(url + "/promote", true);
  assert.equal(promotion.status, 200);
  assert.equal(promotion.data.message.interrupt, true);
  assert.equal((await call("/messages/" + base.seq + "/promote", true)).status, 409);
  assert.equal((await call(url + "/promote", true)).status, 409);
  const before = (await call("?limit=1")).data;
  assert.equal(before.events[0].seq, msg.seq);
  assert.equal(before.events[0].canWithdraw, true);
  const stream = Object.assign(new IncomingMessage(new Socket()), {
    url: "/api/p/demo/events",
    headers,
  });
  const res = new ServerResponse(stream);
  const writes = t.mock.method(res, "write", () => true);
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
  handler(stream, res);
  t.after(() => res.emit("close"));
  const result = await call(url + "/withdraw", true);
  assert.equal(result.status, 200);
  assert.deepEqual(result.data.draft, { thread: "coord", text: "draft", replyTo: base.seq });
  assert.equal(result.data.message.origin, "agent");
  assert.equal((await call(url + "/withdraw", true)).status, 409);
  const fetched = (await call(url)).data.message;
  assert.deepEqual(fetched, result.data.message);
  t.mock.timers.tick(1000);
  const update = writes.mock.calls
    .map((c) => String(c.arguments[0]))
    .find((text) => text.startsWith("event: queue\n"));
  assert.ok(update);
  assert.deepEqual(JSON.parse(update.split("data: ")[1]!).messages, [fetched]);
  const delta = (await call("/events?afterSeq=" + before.cursor)).data;
  assert.deepEqual(delta.events, []);
  assert.deepEqual(delta.queueUpdates, [fetched]);
  const standard = (await call("?limit=1")).data;
  assert.deepEqual(
    standard.events.map((e: { seq: number }) => e.seq),
    [base.seq],
  );
  assert.deepEqual(
    standard.view.undelivered.map((e: { seq: number }) => e.seq),
    [base.seq],
  );
  const history = (await call("/events?detail=1&limit=2")).data;
  assert.deepEqual(
    history.events.map((e: { kind: string }) => e.kind),
    ["message.promoted", "message.withdrawn"],
  );
  const older = (await call("/events?detail=1&limit=2&beforeSeq=" + history.olderBefore)).data;
  assert.deepEqual(older.events[1], fetched);
  assert.equal(older.replySources[base.seq].label, "first");
  assert.equal(standard.events[0].canPromote, false);
  t.mock.timers.tick(3000);
  const cooldown = writes.mock.calls
    .map((write) => String(write.arguments[0]))
    .findLast((text) => text.startsWith("event: queue\n"));
  assert.deepEqual(JSON.parse(cooldown!.split("data: ")[1]!).messages, [
    (await call("/messages/" + base.seq)).data.message,
  ]);
  assert.equal((await call("/messages/" + base.seq)).data.message.canPromote, true);
  const internal = append(box.dir, "demo", { kind: "report", thread: "coord", origin: "hub" });
  assert.equal((await call("/messages/" + internal.seq + "/withdraw", true)).status, 409);
});
