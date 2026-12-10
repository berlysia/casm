import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ensureState } from "../src/state.ts";
import { initProject, appendEvents } from "../src/project/store.ts";
import { createWebHandler } from "../src/project/web/server.ts";
import type { HistoryPage } from "../src/project/web/types.ts";
import { test } from "node:test";
import { eventPage } from "../src/project/web/history.ts";

import type { Event } from "../src/project/types.ts";

const events: Event[] = Array.from({ length: 300 }, (_, i) => ({
  seq: (i + 1) * 2,
  kind: "post",
  thread: "coord",
  text: String(i),
  v: 1,
  origin: "agent" as const,
  at: "",
}));
const read = (query: string) => eventPage(events, new URLSearchParams(query));

test("unpaged history stays compatible and pages join without gaps or duplicates", () => {
  assert.deepEqual(read(""), { events });
  let page = read("limit=50");
  assert.deepEqual(page.events, events.slice(-50));
  let rows: Event[] = page.events;
  while (page.olderBefore) {
    page = read("limit=50&beforeSeq=" + page.olderBefore);
    rows = [...page.events, ...rows];
  }
  assert.deepEqual(rows, events);
  assert.deepEqual(read("afterSeq=596").events, events.slice(-2));
  assert.deepEqual(read("limit=50&beforeSeq=1"), { events: [], olderBefore: null });
  assert.deepEqual(read("limit=50&beforeSeq=999"), read("limit=50"));
});

test("invalid event cursors fail explicitly", () => {
  for (const query of [
    "limit=0",
    "limit=201",
    "beforeSeq=2",
    "limit=2&beforeSeq=-1",
    "limit=1.5",
    "afterSeq=1&limit=50",
    "afterSeq=9007199254740992",
  ])
    assert.throws(() => read(query));
});

test("the thread API pages its own ledger, keeps reply links and omits metadata on older reads", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "casm-history-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = ensureState(join(root, "state"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  initProject(dir, { name: "demo", repo });
  const recorded = appendEvents(dir, "demo", () =>
    Array.from({ length: 302 }, (_, i) => ({
      thread: i === 1 ? "t-0123abcd" : "coord",
      kind: "post",
      text: `ログ ${i}`,
      origin: "agent",
      ...(i === 301 && { replyTo: 1 }),
    })),
  );
  const config = {
    owner: "me@example.com",
    host: "hub.example",
    port: 0,
    httpsPort: 443,
    notify: { ntfy: null },
  };
  const handler = await createWebHandler(dir, config);
  const call = (suffix: string) =>
    new Promise<HistoryPage>((resolve, reject) => {
      const req = new IncomingMessage(new Socket());
      req.method = "GET";
      req.url = "/api/p/demo/threads/coord" + suffix;
      req.headers = { host: config.host, "tailscale-user-login": config.owner };
      let status = 0;
      handler(req, {
        writeHead(code: number) {
          status = code;
        },
        end(body: string) {
          if (status === 200) resolve(JSON.parse(body));
          else reject(new Error(`${status} ${body}`));
        },
      } as ServerResponse);
    });
  const all = await call("");
  assert.equal(all.events.length, 301);
  assert.equal(Object.hasOwn(all, "olderBefore"), false);
  const tail = await call("?limit=50");
  assert.deepEqual(tail.events, all.events.slice(-50));
  assert.equal(tail.replySources?.[1]?.label, "ログ 0");
  const older = await call("/events?limit=50&beforeSeq=" + tail.olderBefore);
  assert.equal(Object.hasOwn(older, "view"), false);
  assert.deepEqual(older.events, all.events.slice(-100, -50));
  assert.deepEqual((await call("?afterSeq=" + recorded.at(-2)!.seq)).events, recorded.slice(-1));
  await assert.rejects(call("?limit=0"), /^Error: 400/);
});
