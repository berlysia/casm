import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import type { Server } from "node:http";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { appendEvents, readEvents } from "../src/project/store.ts";
import { inboxJson } from "../src/project/render.ts";
import { allThreads } from "../src/project/thread.ts";
import { checkRequest, Forbidden } from "../src/project/web/auth.ts";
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
async function windowBox() {
  const box = projectBox();
  const server: Server = createServer(createWebHandler(box.dir, config));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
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
          port,
          method,
          path,
          headers: {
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
function seedCard(dir: string): string {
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
    },
  ]);
  return `c-${ask!.seq}`;
}

test("the window refuses requests that did not come through Serve as the owner", async () => {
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
});

test("reads match the CLI views and the page ships a CSP", async () => {
  const w = await windowBox();
  try {
    seedCard(w.box.dir);
    const inbox = await w.call("GET", "/api/p/demo/inbox");
    assert.deepEqual(
      inbox.json,
      JSON.parse(
        JSON.stringify(inboxJson(allThreads(w.box.dir, "demo"), readEvents(w.box.dir, "demo"))),
      ),
    );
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

test("say from the web is the person's message, confirmed by the tailnet login", async () => {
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
});

test("enrolling needs a live token, once", async () => {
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

test("a card answer needs a passkey over a challenge bound to that option", async () => {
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
    const event = readEvents(w.box.dir, "demo").at(-1)!;
    assert.equal(event.kind, "card.answered");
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

test("a challenge for one card does not answer another, nor a close", async () => {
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

test("of two answers racing on one card, one is recorded", async () => {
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

test("the events stream says when the ledger changed", async () => {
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

test("the page script never writes HTML", () => {
  const app = readFileSync(new URL("../src/project/web/static/app.js", import.meta.url), "utf8");
  assert.doesNotMatch(app, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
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

test("startWeb serves only connections the peer check lets in", async () => {
  const box = projectBox();
  try {
    for (const [allow, expected] of [
      [true, 200],
      [false, "ECONNRESET"],
    ] as const) {
      const server = await startWeb(
        box.dir,
        { ...config, port: 0 },
        { allowPeer: async () => allow },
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
  const app = readFileSync(new URL("../src/project/web/static/app.js", import.meta.url), "utf8");
  assert.doesNotMatch(app, /number === card\.recommended/);
  assert.match(app, /index === card\.recommended/);
});

test("static UI assets satisfy CSP and hook invariants", async () => {
  const html = readFileSync(new URL("../src/project/web/static/index.html", import.meta.url), "utf8");
  const app = readFileSync(new URL("../src/project/web/static/app.js", import.meta.url), "utf8");
  // No inline script body, no <style>, no inline style= or on*= attributes.
  assert.doesNotMatch(html, /<style[\s>]/i);
  assert.doesNotMatch(html, /\sstyle\s*=/i);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1);
  assert.match(scripts[0]![1]!, /\btype="module"/);
  assert.match(scripts[0]![1]!, /\bsrc="\/app\.js"/);
  assert.equal(scripts[0]![2]!.trim(), "");
  // Every getElementById target in app.js must exist in index.html.
  const ids = [...app.matchAll(/getElementById\("([^"]+)"\)/g)].map((m) => m[1]!);
  assert.ok(ids.length > 0);
  for (const id of ids) {
    assert.match(html, new RegExp(`id="${id}"`), `index.html is missing #${id}`);
  }
  const w = await windowBox();
  try {
    for (const [path, type] of [
      ["/", "text/html; charset=utf-8"],
      ["/app.js", "text/javascript; charset=utf-8"],
      ["/style.css", "text/css; charset=utf-8"],
    ] as const) {
      const res = await w.call("GET", path);
      assert.equal(res.status, 200, path);
      assert.equal(res.headers["content-type"], type);
      assert.match(String(res.headers["content-security-policy"]), /style-src 'self'/);
      assert.match(String(res.headers["content-security-policy"]), /connect-src 'self'/);
      assert.doesNotMatch(String(res.headers["content-security-policy"]), /'unsafe-(?:inline|eval)'/);
    }
  } finally {
    await w.close();
  }
});

test("one system stream spans routes and static updates wait for a safe reload", () => {
  const app = readFileSync(new URL("../src/project/web/static/app.js", import.meta.url), "utf8");
  const html = readFileSync(new URL("../src/project/web/static/index.html", import.meta.url), "utf8");
  assert.equal([...app.matchAll(/new EventSource\("\/api\/events"\)/g)].length, 1);
  assert.match(app, /if \(location\.pathname === "\/enroll" \|\| systemSource\) return;/);
  assert.match(app, /systemSource\.addEventListener\("system",[\s\S]*?acceptSystem\(snapshot\)/);
  assert.match(app, /initialStaticHash \?\?= snapshot\.staticHash/);
  assert.match(app, /staticUpdateAvailable = snapshot\.staticHash !== initialStaticHash/);
  assert.match(app, /pendingPosts > 0 \|\| passkeyChecks > 0[\s\S]*?ws\?\.busy > 0/);
  assert.match(app, /composingInput\?\.isConnected/);
  assert.match(app, /live\.source\.readyState !== EventSource\.CLOSED/);
  assert.match(app, /else if \(!blocked\) reloadAssetsButton\.hidden = false/);
  assert.match(app, /if \(hasFormDraft\(\)\) return;[\s\S]*?if \(document\.hidden \? !draft : webRefreshPending\)/);
  assert.match(app, /staticUpdateAvailable && !reloadBlocked\(\)\) reloadWithDraft\(\)/);
  assert.match(html, /id="reload-assets"[^>]*\bhidden>画面を更新<\/button>/);
});

test("reload drafts carry both composers and reply targets and are consumed on workspace entry", () => {
  const app = readFileSync(new URL("../src/project/web/static/app.js", import.meta.url), "utf8");
  assert.match(app, /RELOAD_DRAFT_KEY = "casm\.reloadDraft"/);
  assert.match(app, /get draft\(\) \{ return \{ text: box\.value, reply \}; \}/);
  assert.match(app, /setReply\(draft\?\.reply \?\? null\)/);
  assert.match(app, /w\.dom\.mainComposer\.draft[\s\S]*?new Map\(w\.drafts\)[\s\S]*?w\.dom\.subComposer\.draft/);
  assert.match(app, /sessionStorage\.setItem\(RELOAD_DRAFT_KEY, JSON\.stringify\(draft\)\)[\s\S]*?location\.reload\(\)/);
  assert.match(app, /saved\?\.project !== w\.project[\s\S]*?new Map\(saved\.threads\)[\s\S]*?w\.dom\.mainComposer\.loadDraft[\s\S]*?w\.dom\.subComposer\.loadDraft[\s\S]*?sessionStorage\.removeItem\(RELOAD_DRAFT_KEY\)/);
  assert.match(app, /await reloadProject\(w\);\s*if \(ws === w\) restoreReloadDraft\(w\)/);
  assert.match(app, /composer\.loadDraft\(next, w\.drafts\.get\(next\)\)/);
});

test("system restarts require an operation-bound passkey and Web waits for a new generation", () => {
  const app = readFileSync(new URL("../src/project/web/static/app.js", import.meta.url), "utf8");
  const html = readFileSync(new URL("../src/project/web/static/index.html", import.meta.url), "utf8");
  assert.match(html, /<details id="system-menu"[^>]*\bhidden>/);
  assert.match(html, /id="system-update"[^>]*>更新あり<\/span>/);
  assert.match(app, /\["web", "Web"\], \["hub", "Hub"\][\s\S]*?text: `\$\{label\} 再起動`/);
  assert.match(app, /api\("\/api\/system", undefined, \{ cache: "no-store", signal \}\)/);
  assert.match(app, /systemUpdate\.hidden = !\(systemState\.web\.updateAvailable \|\| systemState\.hub\.updateAvailable\)/);
  assert.match(app, /btn-primary", service\.updateAvailable === true/);
  const restart = app.slice(app.indexOf("async function restartSystem("), app.indexOf("function progressList("));
  assert.match(restart, /api\("\/api\/system\/restart-challenge", \{ target, generation \}\)/);
  assert.match(restart, /options\.allowCredentials\.length === 0[\s\S]*?throw new Error\(PASSKEY_MISSING_MESSAGE\)[\s\S]*?const credential = await sign\(options\);\s*const result = await api\("\/api\/system\/restart", \{ credential, opId: options\.opId \}\)/);
  assert.match(restart, /Hub を再起動しました[\s\S]*?await refreshSystem\(\)/);
  assert.match(restart, /Web を再起動中…[\s\S]*?await waitForWebRestart\(generation\)[\s\S]*?webRefreshPending = true/);
  assert.match(app, /AbortSignal\.timeout\(20_000\)[\s\S]*?setTimeout\(resolve, 1000\)[\s\S]*?web\.generation !== generation/);
  assert.match(app, /userVerification: "required"/);
});

test("app.js defines unified Japanese state labels, verdicts, and passkey enroll guard", () => {
  const app = readFileSync(new URL("../src/project/web/static/app.js", import.meta.url), "utf8");
  for (const [state, label] of [
    ["blocked", "回答待ち"],
    ["review_ready", "確認待ち"],
    ["failed", "失敗"],
    ["paused", "一時停止"],
    ["working", "作業中"],
    ["waiting", "依存待ち"],
    ["idle", "待機中"],
    ["done", "完了"],
  ] as const) {
    assert.match(app, new RegExp(`${state}:\\s*"${label}"`));
  }
  for (const [verdict, label] of [
    ["adopted", "採用"],
    ["patched", "修正して採用"],
    ["redone", "やり直し"],
    ["discarded", "破棄"],
  ] as const) {
    assert.match(app, new RegExp(`id:\\s*"${verdict}"[^}]*label:\\s*"${label}"`));
  }
  assert.match(app, /options\.allowCredentials\.length === 0/);
  assert.match(app, /casm web enroll/);
  assert.match(app, /view\.state !== "done" && view\.state !== "failed"/);
  assert.doesNotMatch(app, /\.style\.|setAttribute\(\s*["']style["']/);
});

test("memory and files endpoints return the shapes the inbox drawers read", async () => {
  const w = await windowBox();
  try {
    seedCard(w.box.dir);
    const memory = await w.call("GET", "/api/p/demo/memory");
    assert.equal(memory.status, 200, memory.text);
    assert.deepEqual(memory.json, { index: null, topics: [] });
    const files = await w.call("GET", "/api/p/demo/files");
    assert.equal(files.status, 200, files.text);
    assert.deepEqual(files.json, { files: [] });
  } finally {
    await w.close();
  }
});

test("the coordinator conversation is readable before and after the person speaks", async () => {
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
});

test("the workspace page has panes, chat bubbles, a working line, undelivered marks and open-thread links", () => {
  const app = readFileSync(new URL("../src/project/web/static/app.js", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/project/web/static/style.css", import.meta.url), "utf8");
  // Three panes, the coordinator conversation and its endpoint.
  for (const needle of ["pane-list", "pane-main", "pane-sub", "workspace-mode", "/threads/coord"])
    assert.ok(app.includes(needle), needle);
  // Chat bubbles: the person on the right, agents on the left, with a time.
  assert.match(app, /event\.origin === "human" \|\| event\.vouched === true/);
  assert.match(app, /msg-right/);
  assert.match(app, /msg-left/);
  assert.match(app, /el\("time"/);
  // Moving "working…" while a turn runs, and the undelivered label.
  assert.match(app, /view\.state === "working"/);
  assert.match(app, /作業中…/);
  assert.match(app, /UNDELIVERED_LABEL = "未配達"/);
  assert.match(app, /view\.undelivered/);
  // Cards in the main conversation lead to their thread; diff and close sit in the thread pane.
  assert.match(app, /スレッドを開く/);
  assert.match(app, /取り込まずに閉じる/);
  assert.match(app, /差分を見る/);
  assert.match(app, /詳細ログ/);
  assert.match(app, /質問 \$\{answerable\.length\} 件へ移動/);
  // Layouts: three columns when wide, two in the middle, tabs on phones; motion respects the user.
  assert.match(css, /\.workspace-mode/);
  assert.match(css, /@media \(min-width: 1100px\)/);
  assert.match(css, /@media \(min-width: 760px\) and \(max-width: 1099px\)/);
  assert.match(css, /@media \(max-width: 759px\)/);
  assert.match(css, /\.msg-right/);
  assert.match(css, /@keyframes working-/);
  assert.match(css, /prefers-reduced-motion: reduce/);
  assert.match(css, /\.thread-row\.is-selected/);
});

test("the window serves the allow-listed library files under /vendor/ and nothing else there", async () => {
  const w = await windowBox();
  try {
    for (const [path, type] of [
      ["/vendor/marked.esm.js", "text/javascript; charset=utf-8"],
      ["/vendor/purify.es.mjs", "text/javascript; charset=utf-8"],
      ["/vendor/diff2html.min.js", "text/javascript; charset=utf-8"],
      ["/vendor/diff2html.min.css", "text/css; charset=utf-8"],
    ] as const) {
      const res = await w.call("GET", path);
      assert.equal(res.status, 200, `${path} (is the package installed?)`);
      assert.equal(res.headers["content-type"], type);
      assert.match(String(res.headers["content-security-policy"]), /script-src 'self'/);
      assert.ok(res.text.length > 0);
    }
    for (const path of [
      "/vendor/",
      "/vendor/marked/package.json",
      "/vendor/%2e%2e%2fpackage.json",
      "/vendor/..%2f..%2fpackage.json",
      "/vendor/constructor",
    ])
      assert.equal((await w.call("GET", path)).status, 404, path);
  } finally {
    await w.close();
  }
});

test("Markdown and diffs go through the vendored libraries and DOMPurify; merge-and-close is offered", () => {
  const app = readFileSync(new URL("../src/project/web/static/app.js", import.meta.url), "utf8");
  const html = readFileSync(new URL("../src/project/web/static/index.html", import.meta.url), "utf8");
  // Loaded from casm web itself, never from another origin.
  assert.match(app, /import\("\/vendor\/marked\.esm\.js"\)/);
  assert.match(app, /import\("\/vendor\/purify\.es\.mjs"\)/);
  assert.match(app, /"\/vendor\/diff2html\.min\.js"/);
  assert.match(html, /href="\/vendor\/diff2html\.min\.css"/);
  assert.doesNotMatch(app + html, /https?:\/\/(?!127\.0\.0\.1)[a-z0-9.-]+\.[a-z]{2,}\//i);
  // Sanitized into a DOM fragment; links limited to http(s), new tab, no opener or referrer.
  assert.match(app, /RETURN_DOM_FRAGMENT: true/);
  assert.match(app, /url\.protocol === "http:" \|\| url\.protocol === "https:"/);
  assert.match(app, /"noopener noreferrer"/);
  assert.match(app, /"_blank"/);
  for (const tag of ["h1", "ul", "ol", "strong", "em", "code", "pre", "a", "table", "blockquote"])
    assert.match(app, new RegExp(`"${tag}"`), tag);
  // Merge-and-close sends the merge flag with the adopted verdict.
  assert.match(app, /merge: true/);
  assert.match(app, /取り込んで閉じる/);
});

test("the page names actions instead of explaining them", () => {
  const app = readFileSync(new URL("../src/project/web/static/app.js", import.meta.url), "utf8");
  // Strings the page shows, comments left out.
  const shown = app
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
  for (const phrase of [
    "この画面だけで完結",
    "hub が順に届けます",
    "--no-ff で取り込み",
    "Ctrl+Enter / Cmd+Enter で送信",
    "回答済み:",
    "記録された結果",
    "次にすること",
    "あなたの確認が必要なスレッドが",
    "①",
    "②",
    "→",
    "✓ ",
  ])
    assert.ok(!shown.includes(phrase), phrase);
  // The keyboard shortcut moves to the send button's title; the buttons say what they do.
  assert.match(app, /title: "Ctrl\+Enter \/ Cmd\+Enter"/);
  for (const label of ["質問に答える", "この端末を登録", "を取り込んで閉じる", "取り込まずに閉じる"])
    assert.ok(app.includes(label), label);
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

test("memory and shelf drawers use scoped topic links and read file content by segment", () => {
  const app = readFileSync(new URL("../src/project/web/static/app.js", import.meta.url), "utf8");
  assert.match(app, /richText\(mem\.index, "drawer-markdown", \{ openTopic/);
  assert.match(app, /fixLinks\(fragment, openTopic\)/);
  assert.match(app, /\^topics\\\/\(/);
  assert.match(app, /\/memory`[\s\S]*?encodeURIComponent\(slug\)/);
  assert.match(app, /richText\(topic\.body, "drawer-markdown"/);
  assert.match(app, /\/files`[\s\S]*?path\.split\("\/"\)\.map\(encodeURIComponent\)\.join\("\/"\)/);
  assert.match(app, /file\.binary[\s\S]*?file\.bytes[\s\S]*?richText\(file\.text[\s\S]*?el\("pre", \{ text: file\.text/);
  assert.match(app, /file\.truncated[\s\S]*?先頭部分のみ表示/);
});

test("project actions bind passkeys to the project version or proposal and archive events lock the workspace", () => {
  const app = readFileSync(new URL("../src/project/web/static/app.js", import.meta.url), "utf8");
  assert.match(app, /api\("\/api\/projects\/manage"\)[\s\S]*?managed\?\.active \?\? await api\("\/api\/projects"\)/);
  assert.match(app, /"\/api\/projects\/create", \{ proposalId: proposal\.id \}/);
  assert.match(app, /\/api\/project-proposals\/\$\{encodeURIComponent\(proposal\.id\)\}\/reject/);
  assert.match(app, /passkeyAction\(`\$\{path\}-challenge`, path, payload\)/);
  assert.match(app, /projectId: project\.projectId,\s*revision: project\.revision,[\s\S]*?\{ confirmName \}/);
  assert.match(app, /input\.value !== name/);
  assert.match(app, /path\.endsWith\("\/archive"\) && error\.status === 409/);
  assert.match(app, /addEventListener\("deleted",/);
  assert.match(app, /addEventListener\("archived",[\s\S]*?workspace\.archived = true/);
  assert.match(app, /const writable = !w\.archived/);
  assert.match(app, /const writable = canSend && !w\.archived/);
});

test("working conversations stream into a disclosure and provide interruption and scoped replies", () => {
  const app = readFileSync(new URL("../src/project/web/static/app.js", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/project/web/static/style.css", import.meta.url), "utf8");
  assert.match(app, /view\?\.state !== "working"[\s\S]*?new EventSource\(`[^\n]*\/live`\)/);
  for (const event of ["live", "done", "error"])
    assert.ok(app.includes(`liveSource.addEventListener("${event}"`), event);
  assert.match(app, /el\("details", \{ class: "working-panel working" \}/);
  assert.match(app, /richText\(text, "msg-bubble", \{ limit: Infinity \}\)/);
  assert.match(app, /syncLive\(w, "main", "coord", view\)/);
  assert.match(app, /syncLive\(w, "sub", w\.threadId, w\.data\.thread\?\.view\)/);
  assert.match(app, /割り込んで送る/);
  assert.match(app, /\.\.\.\(replyTo \? \{ replyTo \} : \{\}\), \.\.\.\(interrupt \? \{ interrupt: true \} : \{\}\)/);
  assert.match(app, /node\.dataset\.seq = String\(event\.seq\)/);
  assert.match(app, /classList\.add\("quote-highlight"\)/);
  assert.match(css, /\.quote-highlight\b/);
});

test("thread review exposes its target ref and separates discard from the other closing verdicts", () => {
  const app = readFileSync(new URL("../src/project/web/static/app.js", import.meta.url), "utf8");
  assert.match(app, /view\.targetRef/);
  assert.match(app, /\/threads\/\$\{encodeURIComponent\(id\)\}\/target`, \{ targetRef \}/);
  assert.match(app, /\$\{data\.diff\.branch\} を取り込む（passkey）/);
  assert.match(app, /disabled: !Object\.hasOwn\(view, "targetRef"\)/);
  assert.match(app, /verdictButton\(project, id, VERDICT_MAP\.discarded\)/);
  assert.match(app, /その他の結果で閉じる/);
  assert.match(app, /VERDICTS\.filter\(\(verdict\) => verdict\.id !== "discarded"\)/);
});
