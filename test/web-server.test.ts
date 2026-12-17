import { cardOptions, isCardAnswerable } from "../src/project/web/client/model/cards.ts";
import { STATE_LABELS } from "../src/project/thread-state.ts";
import { VERDICTS } from "../src/project/web/client/model/status.ts";
import { acquireKeyedLock } from "../src/state.ts";
import assert from "node:assert/strict";
import { createServer, IncomingMessage, request, ServerResponse } from "node:http";
import type { Server } from "node:http";
import { Socket } from "node:net";
import { duplexPair } from "node:stream";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after as afterAll, before as beforeAll, test } from "node:test";
import { appendEvents, readEvents } from "../src/project/store.ts";
import { inboxJson } from "../src/project/render.ts";
import { registerRuntime, setHubSsh } from "../src/project/runtime.ts";
import { shelfRoot } from "../src/project/files.ts";
import { allThreads } from "../src/project/thread.ts";
import { checkRequest, Forbidden } from "../src/project/web/auth.ts";
import { buildWeb } from "../src/project/web/build.ts";
import type { WebConfig } from "../src/project/web/config.ts";
import {
  consumeEnrollToken,
  createEnrollToken,
  ENROLL_TTL_MS,
  enrollTokenLive,
  listCredentials,
  revokeCredential,
} from "../src/project/web/credentials.ts";
import { macPeerOwner, peerUid } from "../src/project/web/peer.ts";
import { createWebHandler, startWeb } from "../src/project/web/server.ts";
import { projectBox } from "./project-helpers.ts";
import { SoftAuthenticator } from "./soft-authenticator.ts";
import { needs } from "./requirements.ts";

const needsTcp = await needs("tcp-listen");

const HOST = "hub.tail0000.ts.net";
const OWNER = "me@example.com";
const config: WebConfig = {
  owner: OWNER,
  host: HOST,
  httpsPort: 8444,
  port: 0,
  notify: { ntfy: null },
};
const ORIGIN = `https://${HOST}:8444`;
const T = "t-0123abcd";
const good = { host: `${HOST}:8444`, "tailscale-user-login": OWNER, origin: ORIGIN };

const outdir = mkdtempSync(join(tmpdir(), "casm-web-server-"));
beforeAll(async () => {
  await buildWeb({ outdir });
});
afterAll(() => rmSync(outdir, { recursive: true, force: true }));

test("checkRequest lets the owner in through Serve and refuses everything else", () => {
  assert.equal(
    checkRequest("GET", { host: `${HOST}:8444`, "tailscale-user-login": OWNER }, config),
    OWNER,
  );
  assert.equal(checkRequest("POST", { ...good, "sec-fetch-site": "same-origin" }, config), OWNER);
  for (const headers of [
    { ...good, host: "127.0.0.1:7417" },
    { ...good, host: HOST },
    { ...good, "tailscale-user-login": "other@example.com" },
    { host: good.host, origin: ORIGIN },
    { ...good, "tailscale-user-login": [OWNER, OWNER] as unknown as string },
  ])
    assert.throws(() => checkRequest("GET", headers, config), Forbidden, JSON.stringify(headers));
  for (const headers of [
    { ...good, origin: "https://evil.example" },
    { host: good.host, "tailscale-user-login": OWNER },
    { ...good, "sec-fetch-site": "cross-site" },
  ])
    assert.throws(() => checkRequest("POST", headers, config), Forbidden, JSON.stringify(headers));
  const on443 = { ...config, httpsPort: 443 };
  assert.equal(checkRequest("GET", { host: HOST, "tailscale-user-login": OWNER }, on443), OWNER);
  assert.equal(
    checkRequest("GET", { host: `${HOST}:443`, "tailscale-user-login": OWNER }, on443),
    OWNER,
  );
});

test("peerUid reads the owner of the other end from /proc/net/tcp and tcp6", () => {
  const header =
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
  const tcp = `${header}   0: 0100007F:1CF9 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 1 1\n`;
  const tcp6 = `${header}   0: 0000000000000000FFFF00000100007F:D431 0000000000000000FFFF00000100007F:1CF9 01 00000000:00000000 00:00000000 00000000     0        0 2 1\n`;
  const read = (path: string): string => (path.endsWith("6") ? tcp6 : tcp);
  // casm web is on 0x1CF9 (7417); tailscaled connects from 0xD431 (54321).
  assert.equal(peerUid(0xd431, 0x1cf9, read), 0);
  assert.equal(peerUid(0x1cf9, 0xd431, read), 1000);
  assert.equal(peerUid(1, 2, read), null);
  assert.equal(
    peerUid(1, 2, () => {
      throw new Error("no proc");
    }),
    null,
  );
});

test("enroll tokens: only the hash is kept, 0600, single use, and they expire", () => {
  const box = projectBox();
  try {
    const now = Date.now();
    const token = createEnrollToken(box.dir, now);
    const path = join(box.dir, "web", "enroll.json");
    assert.equal(readFileSync(path, "utf8").includes(token), false);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(enrollTokenLive(box.dir, token, now), true);
    assert.equal(enrollTokenLive(box.dir, "other", now), false);
    assert.equal(enrollTokenLive(box.dir, token, now + ENROLL_TTL_MS + 1), false);
    assert.equal(consumeEnrollToken(box.dir, token, now + ENROLL_TTL_MS + 1), false);
    const second = createEnrollToken(box.dir, now);
    assert.equal(consumeEnrollToken(box.dir, second, now), true);
    assert.equal(consumeEnrollToken(box.dir, second, now), false);
  } finally {
    box.cleanup();
  }
});

// A running window on an ephemeral port plus a soft passkey enrolled through it.
async function windowBox(transport: "tcp" | "memory" = "tcp") {
  const box = projectBox();
  const server: Server = createServer(await createWebHandler(box.dir, config, { outdir }));
  if (transport === "tcp")
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number } | null)?.port;
  const call = (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = good,
  ): Promise<{ status: number; json: any; text: string; headers: Record<string, unknown> }> =>
    new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const req = request(
        {
          host: "127.0.0.1",
          ...(transport === "tcp"
            ? { port }
            : {
                createConnection: () => {
                  const [client, peer] = duplexPair();
                  server.emit("connection", peer);
                  return client as Socket;
                },
              }),
          method,
          path,
          headers: {
            connection: "close",
            ...headers,
            ...(data === undefined ? {} : { "content-type": "application/json" }),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let json: unknown = null;
            try {
              json = JSON.parse(text);
            } catch {}
            resolve({ status: res.statusCode!, json, text, headers: res.headers });
          });
        },
      );
      req.on("error", reject);
      req.end(data);
    });
  const passkey = new SoftAuthenticator(HOST, ORIGIN);
  const enroll = async (auth = passkey) => {
    const token = createEnrollToken(box.dir);
    const options = await call("POST", "/api/enroll/options", { token });
    assert.equal(options.status, 200, options.text);
    const done = await call("POST", "/api/enroll", {
      token,
      name: "phone",
      credential: auth.register(options.json.challenge),
    });
    return done;
  };
  const close = async (): Promise<void> => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    box.cleanup();
  };
  return { box, port, call, passkey, enroll, close };
}
function seedCard(dir: string, extra: Record<string, unknown> = {}): string {
  const [, ask] = appendEvents(dir, "demo", () => [
    {
      kind: "thread.created",
      origin: "human",
      thread: T,
      casmId: "00000000-0000-4000-8000-000000000001",
      handle: "codex:casm-00000000-0000-4000-8000-000000000001",
      title: "t",
      agent: "codex",
    },
    {
      kind: "ask",
      origin: "agent",
      thread: T,
      casmId: "00000000-0000-4000-8000-000000000001",
      turn: 1,
      question: "q",
      options: [
        { label: "はい", consequence: "x" },
        { label: "いいえ", consequence: "y" },
      ],
      recommended: 0,
      ...extra,
    },
  ]);
  return `c-${ask!.seq}`;
}

test(
  "the window refuses requests that did not come through Serve as the owner",
  needsTcp,
  async () => {
    const w = await windowBox();
    try {
      assert.equal(
        (await w.call("GET", "/api/projects", undefined, { host: "127.0.0.1" })).status,
        403,
      );
      assert.equal(
        (
          await w.call(
            "POST",
            "/api/p/demo/say",
            { text: "x" },
            { host: good.host, "tailscale-user-login": OWNER },
          )
        ).status,
        403,
      );
      assert.equal((await w.call("GET", "/api/nothing")).status, 404);
    } finally {
      await w.close();
    }
  },
);

test("reads match the CLI views and the page ships a CSP", needsTcp, async () => {
  const w = await windowBox();
  try {
    seedCard(w.box.dir);
    const inbox = await w.call("GET", "/api/p/demo/inbox");
    assert.deepEqual(inbox.json, {
      ...JSON.parse(
        JSON.stringify(inboxJson(allThreads(w.box.dir, "demo"), readEvents(w.box.dir, "demo"))),
      ),
      hub: { running: false },
      coordinator: { agent: "claude", model: null, effort: null },
    });
    // A live `casm hub run` holds the casm-hub lock; the window reports it.
    const release = acquireKeyedLock(w.box.dir, "casm-hub", { attempts: 1 });
    try {
      assert.deepEqual((await w.call("GET", "/api/p/demo/inbox")).json.hub, { running: true });
    } finally {
      release();
    }
    const projects = await w.call("GET", "/api/projects");
    assert.deepEqual(projects.json, [{ name: "demo", threads: 1, open: 1, cards: 1 }]);
    const thread = await w.call("GET", `/api/p/demo/threads/${T}`);
    assert.equal(thread.status, 200);
    assert.equal(thread.json.diff, null);
    const page = await w.call("GET", "/");
    assert.match(String(page.headers["content-security-policy"]), /script-src 'self'/);
    assert.equal((await w.call("GET", "/api/p/..%2f..%2fetc/inbox")).status, 400);
  } finally {
    await w.close();
  }
});

test(
  "say from the web is the person's message, confirmed by the tailnet login",
  needsTcp,
  async () => {
    const w = await windowBox();
    try {
      const said = await w.call("POST", "/api/p/demo/say", { text: "hello" });
      assert.equal(said.status, 200, said.text);
      const event = readEvents(w.box.dir, "demo").at(-1)!;
      assert.equal(event.origin, "human");
      assert.equal(event.assurance, "tailnet");
      assert.equal(event.by, OWNER);
      assert.equal(event.text, "hello");
    } finally {
      await w.close();
    }
  },
);

test("enrolling needs a live token, once", needsTcp, async () => {
  const w = await windowBox();
  try {
    const done = await w.enroll();
    assert.equal(done.status, 200, done.text);
    assert.equal(listCredentials(w.box.dir).length, 1);
    assert.equal((await w.call("POST", "/api/enroll/options", { token: "nope" })).status, 403);
    const token = createEnrollToken(w.box.dir);
    const options = await w.call("POST", "/api/enroll/options", { token });
    const other = new SoftAuthenticator(HOST, ORIGIN);
    const wrongToken = await w.call("POST", "/api/enroll", {
      token: "nope",
      credential: other.register(options.json.challenge),
    });
    assert.equal(wrongToken.status, 400);
    assert.equal(listCredentials(w.box.dir).length, 1);
    assert.equal(revokeCredential(w.box.dir, w.passkey.credentialId.slice(0, 8)).length, 1);
    assert.equal(listCredentials(w.box.dir).length, 0);
  } finally {
    await w.close();
  }
});

test("a card answer needs a passkey over a challenge bound to that option", needsTcp, async () => {
  const w = await windowBox();
  try {
    await w.enroll();
    const card = seedCard(w.box.dir);
    const challenge = await w.call("POST", `/api/p/demo/cards/${card}/challenge`, { option: 2 });
    assert.equal(challenge.status, 200, challenge.text);
    // No passkey, then a passkey that is not registered: refused.
    assert.equal((await w.call("POST", `/api/p/demo/cards/${card}/answer`, {})).status, 400);
    const stranger = new SoftAuthenticator(HOST, ORIGIN);
    assert.equal(
      (
        await w.call("POST", `/api/p/demo/cards/${card}/answer`, {
          option: 1,
          credential: stranger.assert(challenge.json.challenge),
        })
      ).status,
      400,
    );
    // The body's option is ignored: the bound option (2) is recorded.
    const answered = await w.call("POST", `/api/p/demo/cards/${card}/answer`, {
      option: 1,
      credential: w.passkey.assert(challenge.json.challenge),
    });
    assert.equal(answered.status, 200, answered.text);
    assert.equal(answered.json.label, "いいえ");
    const event = readEvents(w.box.dir, "demo").findLast((e) => e.kind === "card.answered")!;
    assert.equal(event.assurance, "passkey");
    assert.equal(event.by, OWNER);
    assert.equal(event.credential, w.passkey.credentialId);
    for (const field of ["authenticatorData", "clientDataJSON", "signature"])
      assert.equal(typeof event[field], "string");
    // The same challenge again: refused.
    const again = await w.call("POST", `/api/p/demo/cards/${card}/answer`, {
      credential: w.passkey.assert(challenge.json.challenge),
    });
    assert.equal(again.status, 400);
  } finally {
    await w.close();
  }
});

test("a card about a step that can be undone is answered without a passkey", needsTcp, async () => {
  const w = await windowBox();
  try {
    const card = seedCard(w.box.dir, { irreversible: false });
    assert.equal((await w.call("POST", `/api/p/demo/cards/${card}/answer`, {})).status, 400);
    const answered = await w.call("POST", `/api/p/demo/cards/${card}/answer`, { option: 2 });
    assert.equal(answered.status, 200, answered.text);
    assert.equal(answered.json.label, "いいえ");
    const event = readEvents(w.box.dir, "demo").findLast((e) => e.kind === "card.answered")!;
    assert.equal(event.assurance, "tailnet");
    assert.equal(event.by, OWNER);
    // An irreversible card still refuses the same request.
    const gated = seedCard(w.box.dir, { irreversible: true });
    const refused = await w.call("POST", `/api/p/demo/cards/${gated}/answer`, { option: 1 });
    assert.equal(refused.status, 400);
    assert.match(refused.text, /passkey/);
  } finally {
    await w.close();
  }
});

test("a card takes the person's own words, and the passkey covers them", async () => {
  const w = await windowBox("memory");
  try {
    // Without a passkey: words alone, then refusals for blank words and a hub gate.
    const undoable = seedCard(w.box.dir, { irreversible: false });
    const blank = await w.call("POST", `/api/p/demo/cards/${undoable}/answer`, { text: "  " });
    assert.equal(blank.status, 400);
    const words = await w.call("POST", `/api/p/demo/cards/${undoable}/answer`, {
      text: "どちらでもなく原因を調べて",
    });
    assert.equal(words.status, 200, words.text);
    assert.deepEqual(
      [words.json.option, words.json.label, words.json.text],
      [null, null, "どちらでもなく原因を調べて"],
    );
    const event = readEvents(w.box.dir, "demo").findLast((e) => e.kind === "card.answered")!;
    assert.deepEqual(
      [event.option, event.label, event.text, event.assurance],
      [undefined, undefined, "どちらでもなく原因を調べて", "tailnet"],
    );
    const gate = seedCard(w.box.dir, { origin: "hub", irreversible: false, recommended: null });
    const refused = await w.call("POST", `/api/p/demo/cards/${gate}/answer`, {
      option: 1,
      text: "x",
    });
    assert.equal(refused.status, 400);
    assert.match(refused.text, /option number only/);
    // With a passkey: the words are bound to the challenge, so the body cannot change them.
    await w.enroll();
    const card = seedCard(w.box.dir);
    const challenge = await w.call("POST", `/api/p/demo/cards/${card}/challenge`, {
      option: 1,
      text: "テストは後回しでよい",
    });
    assert.equal(challenge.status, 200, challenge.text);
    const answered = await w.call("POST", `/api/p/demo/cards/${card}/answer`, {
      text: "書き換えた文",
      credential: w.passkey.assert(challenge.json.challenge),
    });
    assert.equal(answered.status, 200, answered.text);
    const signed = readEvents(w.box.dir, "demo").findLast((e) => e.kind === "card.answered")!;
    assert.deepEqual(
      [signed.option, signed.label, signed.text, signed.assurance],
      [1, "はい", "テストは後回しでよい", "passkey"],
    );
  } finally {
    await w.close();
  }
});

test("a challenge for one card does not answer another, nor a close", needsTcp, async () => {
  const w = await windowBox();
  try {
    await w.enroll();
    const card = seedCard(w.box.dir);
    const closeChallenge = await w.call("POST", `/api/p/demo/threads/${T}/close-challenge`, {});
    assert.equal(closeChallenge.status, 200, closeChallenge.text);
    const misuse = await w.call("POST", `/api/p/demo/cards/${card}/answer`, {
      credential: w.passkey.assert(closeChallenge.json.challenge),
    });
    assert.equal(misuse.status, 400);
    assert.equal(readEvents(w.box.dir, "demo").at(-1)!.kind, "ask");
    const closed = await w.call("POST", `/api/p/demo/threads/${T}/close`, {
      credential: w.passkey.assert(closeChallenge.json.challenge),
    });
    assert.equal(closed.status, 200, closed.text);
    const event = readEvents(w.box.dir, "demo").at(-1)!;
    assert.equal(event.kind, "thread.closed");
    assert.equal(event.assurance, "passkey");
  } finally {
    await w.close();
  }
});

test("of two answers racing on one card, one is recorded", needsTcp, async () => {
  const w = await windowBox();
  try {
    await w.enroll();
    const card = seedCard(w.box.dir);
    const [a, b] = await Promise.all([
      w.call("POST", `/api/p/demo/cards/${card}/challenge`, { option: 1 }),
      w.call("POST", `/api/p/demo/cards/${card}/challenge`, { option: 2 }),
    ]);
    const results = await Promise.all([
      w.call("POST", `/api/p/demo/cards/${card}/answer`, {
        credential: w.passkey.assert(a.json.challenge),
      }),
      w.call("POST", `/api/p/demo/cards/${card}/answer`, {
        credential: w.passkey.assert(b.json.challenge),
      }),
    ]);
    assert.deepEqual(results.map((r) => r.status).toSorted(), [200, 400]);
    assert.equal(readEvents(w.box.dir, "demo").filter((e) => e.kind === "card.answered").length, 1);
  } finally {
    await w.close();
  }
});

test("the events stream says when the ledger changed", needsTcp, async () => {
  const w = await windowBox();
  try {
    const seen = await new Promise<string>((resolve, reject) => {
      let text = "";
      const req = request(
        { host: "127.0.0.1", port: w.port, path: "/api/p/demo/events", headers: good },
        (res) => {
          assert.equal(res.headers["content-type"], "text/event-stream");
          res.on("data", (chunk: Buffer) => {
            text += chunk.toString("utf8");
            if (text.includes("retry:") && !text.includes("said")) {
              text += "said";
              void w.call("POST", "/api/p/demo/say", { text: "ping" });
            }
            if (text.includes("event: changed")) {
              req.destroy();
              resolve(text);
            }
          });
        },
      );
      req.on("error", (error) => (text.includes("event: changed") ? undefined : reject(error)));
      req.end();
    });
    assert.match(seen, /event: changed\ndata: \d+/);
  } finally {
    await w.close();
  }
});

test("SSH waiting changes refresh the event stream without a ledger write or socket", async (t) => {
  const box = projectBox();
  const finish = registerRuntime(box.dir, "hub", {});
  const req = new IncomingMessage(new Socket());
  req.url = "/api/p/demo/events";
  req.headers = good;
  const res = new ServerResponse(req);
  const writes = t.mock.method(res, "write", () => true);
  try {
    const handler = await createWebHandler(box.dir, config, { outdir });
    t.mock.timers.enable({ apis: ["setInterval"] });
    handler(req, res);
    assert.match(String(writes.mock.calls[0]?.arguments[0]), /^retry:/);
    const changed = () =>
      writes.mock.calls.filter(({ arguments: [chunk] }) =>
        String(chunk).startsWith("event: changed"),
      );
    const state = {
      locked: true,
      watcher: "keys" as const,
      command: "keys ssh unlock",
      since: new Date().toISOString(),
      error: null,
    };
    setHubSsh(box.dir, { state, operations: { other: ["checkout"] } });
    t.mock.timers.tick(1000);
    assert.equal(changed().length, 0);
    setHubSsh(box.dir, { state, operations: { demo: ["checkout"] } });
    t.mock.timers.tick(1000);
    assert.equal(changed().length, 1);
    setHubSsh(box.dir, {
      state: { ...state, command: "ssh-add" },
      operations: { demo: ["checkout"] },
    });
    t.mock.timers.tick(1000);
    assert.equal(changed().length, 2);
    setHubSsh(box.dir, null);
    t.mock.timers.tick(1000);
    assert.equal(changed().length, 3);
  } finally {
    res.emit("close");
    finish();
    box.cleanup();
  }
});

const run =
  (stdout: string, status = 0) =>
  async () => ({ status, stdout });

test("macOS: a connection from a process of the user's own uid is found with lsof", async () => {
  // casm web on 7417; the peer connects from 54321. lsof lists both ends of the pair.
  const listing = [
    "p100",
    "u501",
    "f20",
    "n127.0.0.1:7417->127.0.0.1:54321",
    "p200",
    "u501",
    "f5",
    "n127.0.0.1:54321->127.0.0.1:7417",
  ].join("\n");
  assert.equal(await macPeerOwner(54321, 7417, 501, run(listing)), "self");
  // The peer belongs to root (visible) or is not visible at all: another user.
  assert.equal(
    await macPeerOwner(54321, 7417, 501, run(listing.replace("p200\nu501", "p200\nu0"))),
    "other",
  );
  assert.equal(
    await macPeerOwner(54321, 7417, 501, run("p100\nu501\nf20\nn127.0.0.1:7417->127.0.0.1:54321")),
    "other",
  );
  assert.equal(await macPeerOwner(54321, 7417, 501, run("", 1)), "other");
  await assert.rejects(macPeerOwner(54321, 7417, 501, run("", 2)));
});

const getProjects = (port: number) =>
  new Promise<number | string>((resolve) => {
    const req = request(
      { host: "127.0.0.1", port, path: "/api/projects", headers: good },
      (res) => {
        res.resume();
        resolve(res.statusCode!);
      },
    );
    req.on("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "error"));
    req.end();
  });

test("startWeb serves only connections the peer check lets in", needsTcp, async () => {
  const box = projectBox();
  try {
    for (const [allow, expected] of [
      [true, 200],
      [false, "ECONNRESET"],
    ] as const) {
      const server = await startWeb(
        box.dir,
        { ...config, port: 0 },
        { outdir, allowPeer: async () => allow },
      );
      try {
        assert.equal(await getProjects(server.port), expected);
      } finally {
        await server.close();
      }
    }
  } finally {
    box.cleanup();
  }
});

test("the page marks the recommended option by its 0-based index, as the ledger stores it", () => {
  const options = cardOptions({
    recommended: 0,
    answered: null,
    options: ["a", "b"].map((label) => ({ label, consequence: "" })),
  });
  assert.deepEqual(
    options.map((o) => [o.number, o.recommended]),
    [
      [1, true],
      [2, false],
    ],
  );
});

test("static UI assets satisfy CSP and hook invariants", needsTcp, async () => {
  const html = readFileSync(join(outdir, "current", "index.html"), "utf8");
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1);
  assert.match(scripts[0]![1]!, /type="module" src="\/assets\/[^"]+\.js"/);
  assert.equal(scripts[0]![2]!.trim(), "");
  assert.doesNotMatch(html, /<style[\s>]|\sstyle\s*=|\son[a-z]+\s*=/i);
  assert.match(html, /id="root"/);
  const manifest = JSON.parse(
    readFileSync(join(outdir, "current", "manifest.json"), "utf8"),
  ) as Record<string, string>;
  const w = await windowBox();
  try {
    for (const [path, type] of Object.entries({ "/": "text/html; charset=utf-8", ...manifest })) {
      const res = await w.call("GET", path);
      assert.equal(res.status, 200, path);
      assert.equal(res.headers["content-type"], type);
      const policy = String(res.headers["content-security-policy"]);
      assert.match(policy, /style-src 'self'/);
      assert.match(policy, /connect-src 'self'/);
      assert.doesNotMatch(policy, /'unsafe-(?:inline|eval)'/);
    }
  } finally {
    await w.close();
  }
});

test("the React client defines unified Japanese state labels, verdicts, and passkey enroll guard", () => {
  for (const [state, label] of [
    ["blocked", "停止中"],
    ["review_ready", "確認待ち"],
    ["failed", "失敗"],
    ["paused", "一時停止"],
    ["working", "作業中"],
    ["waiting", "開始待ち"],
    ["idle", "待機中"],
    ["done", "完了"],
  ] as const) {
    assert.equal(STATE_LABELS[state], label);
  }
  for (const [verdict, label] of [
    ["adopted", "採用"],
    ["patched", "修正して採用"],
    ["redone", "やり直し"],
    ["discarded", "破棄"],
  ] as const) {
    assert.equal(VERDICTS.find((v) => v.id === verdict)?.label, label);
  }
  for (const state of ["done", "failed"] as const)
    assert.equal(isCardAnswerable({ answered: null, withdrawn: null }, { state }), false);
  const client = readFileSync(
    new URL("../src/project/web/client/data.ts", import.meta.url),
    "utf8",
  );
  assert.match(client, /!options.allowCredentials\?\.length/);
  assert.match(client, /登録用の URL/);
});

test(
  "memory and files endpoints return the shapes the library drawer reads",
  needsTcp,
  async () => {
    const w = await windowBox();
    try {
      seedCard(w.box.dir);
      const memory = await w.call("GET", "/api/p/demo/memory");
      assert.equal(memory.status, 200, memory.text);
      assert.deepEqual(memory.json, { topics: [] });
      const files = await w.call("GET", "/api/p/demo/files");
      assert.equal(files.status, 200, files.text);
      assert.deepEqual(files.json, { files: [] });
    } finally {
      await w.close();
    }
  },
);

test(
  "the coordinator conversation is readable before and after the person speaks",
  needsTcp,
  async () => {
    const w = await windowBox();
    try {
      const before = await w.call("GET", "/api/p/demo/threads/coord");
      assert.equal(before.status, 200, before.text);
      assert.equal(before.json.view.thread, "coord");
      assert.equal(before.json.view.casmId, null);
      assert.ok(Array.isArray(before.json.events));
      const said = await w.call("POST", "/api/p/demo/say", { text: "hello" });
      assert.equal(said.status, 200, said.text);
      const after = await w.call("GET", "/api/p/demo/threads/coord");
      assert.equal(after.status, 200, after.text);
      const message = after.json.events.find((e: any) => e.seq === said.json.seq);
      assert.equal(message.kind, "message");
      assert.equal(message.origin, "human");
      assert.equal(message.text, "hello");
      // Not yet delivered by the hub: the page marks it as such.
      assert.ok(after.json.view.undelivered.some((e: any) => e.seq === said.json.seq));
    } finally {
      await w.close();
    }
  },
);

test(
  "a merge close is refused before signing when there is no branch, and binds merge",
  needsTcp,
  async () => {
    const w = await windowBox();
    try {
      await w.enroll();
      seedCard(w.box.dir);
      // T is a seeded thread without a branch to merge.
      const refused = await w.call("POST", `/api/p/demo/threads/${T}/close-challenge`, {
        verdict: "adopted",
        merge: true,
      });
      assert.equal(refused.status, 400);
      assert.match(refused.json.error, /working|no worker|no worktree branch/);
      assert.equal(refused.json.challenge, undefined);
      const wrongVerdict = await w.call("POST", `/api/p/demo/threads/${T}/close-challenge`, {
        verdict: "patched",
        merge: true,
      });
      assert.equal(wrongVerdict.status, 400);
    } finally {
      await w.close();
    }
  },
);

test("a thread read carries the hub's check and the shelf pictures, which the window serves", async () => {
  const w = await windowBox("memory");
  try {
    seedCard(w.box.dir);
    const shots = join(shelfRoot(w.box.dir, "demo"), T, "shots");
    mkdirSync(shots, { recursive: true, mode: 0o700 });
    const png = Buffer.from("89504e470d0a1a0a", "hex");
    writeFileSync(join(shots, "main.png"), png, { mode: 0o600 });
    writeFileSync(join(shots, "evil.svg"), "<svg onload='x'/>", { mode: 0o600 });
    appendEvents(w.box.dir, "demo", () => [
      { kind: "file.put", origin: "agent", thread: T, path: "shots/main.png", from: "a.png" },
      { kind: "file.put", origin: "agent", thread: T, path: "shots/evil.svg", from: "a.svg" },
      {
        kind: "verify.started",
        origin: "hub",
        thread: "coord",
        about: T,
        commit: "a".repeat(40),
        command: "pnpm test",
        pid: null,
        pidStart: null,
      },
    ]);
    const started = readEvents(w.box.dir, "demo").at(-1)!;
    appendEvents(w.box.dir, "demo", () => [
      {
        kind: "verify.finished",
        origin: "hub",
        thread: "coord",
        about: T,
        started: started.seq,
        ok: false,
        exitCode: 1,
        tail: "1 failing",
      },
    ]);
    const read = await w.call("GET", `/api/p/demo/threads/${T}`);
    assert.equal(read.status, 200);
    assert.deepEqual(read.json.images, [`${T}/shots/main.png`]);
    assert.equal(read.json.verify.state, "failed");
    assert.equal(read.json.verify.tail, "1 failing");
    const image = await w.call("GET", `/api/p/demo/shelf/${T}/shots/main.png`);
    assert.equal(image.status, 200);
    assert.equal(image.headers["content-type"], "image/png");
    assert.match(String(image.headers["content-security-policy"]), /sandbox/);
    const svg = await w.call("GET", `/api/p/demo/shelf/${T}/shots/evil.svg`);
    assert.match(String(svg.headers["content-disposition"]), /^attachment/);
    assert.equal(
      (await w.call("GET", `/api/p/demo/shelf/${T}/..%2f..%2fproject.json`)).status,
      400,
    );
    assert.equal((await w.call("GET", `/api/p/demo/shelf/${T}/shots/none.png`)).status, 404);
  } finally {
    await w.close();
  }
});

test("diff line numbers share the row with their code and the thread title keeps × beside it", () => {
  const css = readFileSync(new URL("../src/project/web/static/style.css", import.meta.url), "utf8");
  const rule = (selector: string): string => {
    const start = css.lastIndexOf(`${selector} {`);
    assert.ok(start >= 0, selector);
    return css.slice(start, css.indexOf("}", start));
  };
  const numbers = rule(".d2h-host .d2h-code-linenumber");
  assert.match(numbers, /display: table-cell/);
  assert.doesNotMatch(numbers, /position: absolute/);
  assert.match(numbers, /width: var\(--ln-col\)/);
  assert.match(rule(".d2h-host .d2h-code-line"), /display: block/);
  assert.match(rule(".sub-head .pane-head-row"), /flex-wrap: nowrap/);
});

test("queue action binds the project, thread, operation, seqs and timing to a single passkey assertion", async (t) => {
  const w = await windowBox("memory");
  t.after(w.close);
  await w.enroll();
  const [, a, b] = appendEvents(w.box.dir, "demo", () => [
    {
      kind: "thread.created",
      thread: T,
      origin: "human",
      agent: "codex",
      title: "original",
      after: ["t-00000001"],
    },
    { kind: "message", thread: T, origin: "agent", from: "coord", text: "first" },
    { kind: "message", thread: T, origin: "human", text: "second" },
  ]);
  const path = "/api/p/demo/threads/" + T + "/messages/";
  const before = (await w.call("GET", path + a!.seq)).json.message;
  assert.equal(before.canWithdraw, true);
  assert.equal(before.canReroute, true);
  assert.equal(before.withdrawRequiresPasskey, true);
  assert.equal((await w.call("POST", path + a!.seq + "/withdraw", {})).status, 409);
  assert.equal(before.canPromote, false);
  const input = { action: "reroute", seqs: [a!.seq] };
  const challenge = await w.call("POST", path + "action-challenge", input);
  assert.equal(challenge.status, 200, challenge.text);
  assert.equal((await w.call("POST", path + "action", input)).status, 400);
  const body = {
    credential: w.passkey.assert(challenge.json.challenge),
    action: "withdraw",
    seqs: [b!.seq],
    waitDelivery: false,
  };
  assert.equal((await w.call("POST", path.replace(T, "coord") + "action", body)).status, 400);
  const result = await w.call("POST", path + "action", body);
  assert.equal(result.status, 200, result.text);
  assert.deepEqual(result.json.seqs, [a!.seq]);
  assert.equal(result.json.waitDelivery, true);
  assert.equal(result.json.requestSeq, result.json.operationSeq);
  assert.equal((await w.call("POST", path + "action", body)).status, 400);
  const after = (await w.call("GET", path + a!.seq)).json.message;
  assert.equal(after.rerouteRequestSeq, result.json.requestSeq);
  assert.equal(after.canReroute, false);
  assert.equal((await w.call("GET", path + b!.seq)).json.message.deliveryState, "queued");
  assert.equal(readEvents(w.box.dir, "demo").at(-1)?.assurance, "passkey");
  const delta = await w.call("GET", "/api/p/demo/threads/" + T + "/events?afterSeq=" + b!.seq);
  assert.deepEqual(delta.json.queueUpdates, [after]);
  const place = await w.call("GET", "/api/p/demo/posts/" + b!.seq);
  assert.deepEqual(place.json, { seq: b!.seq, kind: "message", threads: [T], detail: false });
  assert.equal((await w.call("GET", "/api/p/demo/posts/999999")).status, 404);
  for (const seq of [a!.seq, b!.seq]) {
    const sign = await w.call("POST", path + "action-challenge", {
      action: "withdraw",
      seqs: [seq],
    });
    const withdrawn = await w.call("POST", path + "action", {
      credential: w.passkey.assert(sign.json.challenge),
    });
    if (seq === a!.seq) assert.equal(withdrawn.status, 409);
    else {
      assert.equal(withdrawn.status, 200, withdrawn.text);
      assert.equal(withdrawn.json.requestSeq, null);
    }
  }
});

test("the window serves the PWA files and keeps this device's Web Push subscription", async () => {
  const w = await windowBox("memory");
  try {
    const sw = await w.call("GET", "/sw.js");
    assert.equal(sw.status, 200);
    assert.match(String(sw.headers["content-type"]), /^text\/javascript/);
    assert.equal(sw.headers["cache-control"], "no-store");
    assert.match(sw.text, /showNotification/);
    const manifest = await w.call("GET", "/manifest.webmanifest");
    assert.equal(manifest.json.display, "standalone");
    assert.equal((await w.call("GET", "/apple-touch-icon.png")).status, 200);
    assert.match((await w.call("GET", "/")).text, /rel="manifest"/);
    // Outside the tailnet the files are refused like everything else.
    assert.equal((await w.call("GET", "/sw.js", undefined, { host: "127.0.0.1" })).status, 403);

    const key = await w.call("GET", "/api/push");
    assert.equal(key.status, 200, key.text);
    assert.equal(Buffer.from(key.json.publicKey, "base64url").length, 65);
    assert.equal(key.json.devices, 0);
    assert.equal(statSync(join(w.box.dir, "web", "vapid.json")).mode & 0o777, 0o600);
    assert.doesNotMatch(key.text, /"d"/);

    const p256dh = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString("base64url");
    const auth = Buffer.alloc(16, 2).toString("base64url");
    const endpoint = "https://web.push.apple.com/device";
    const refused = await w.call("POST", "/api/push/subscribe", {
      endpoint: "https://127.0.0.1:9/hook",
      keys: { p256dh, auth },
    });
    assert.equal(refused.status, 400);
    const crossSite = await w.call(
      "POST",
      "/api/push/subscribe",
      { endpoint, keys: { p256dh, auth } },
      { ...good, origin: "https://evil.example" },
    );
    assert.equal(crossSite.status, 403);
    const added = await w.call("POST", "/api/push/subscribe", { endpoint, keys: { p256dh, auth } });
    assert.equal(added.status, 200, added.text);
    assert.equal(added.json.devices, 1);
    const unknown = await w.call("POST", "/api/push/test", { endpoint: endpoint + "-other" });
    assert.equal(unknown.status, 400);
    const removed = await w.call("POST", "/api/push/unsubscribe", { endpoint });
    assert.deepEqual(removed.json, { removed: true });
    assert.equal((await w.call("GET", "/api/push")).json.devices, 0);
  } finally {
    await w.close();
  }
});
