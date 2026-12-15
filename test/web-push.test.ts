import assert from "node:assert/strict";
import { createDecipheriv, createECDH, createHmac, createPublicKey, verify } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { appendEvents, COORD } from "../src/project/store.ts";
import type { Decision } from "../src/project/types.ts";
import type { WebConfig } from "../src/project/web/config.ts";
import { newDecisions, notifyOnce, pushSenders } from "../src/project/web/notify.ts";
import type { Sender } from "../src/project/web/notify.ts";
import {
  addSubscription,
  encryptPayload,
  listSubscriptions,
  pushDiagnostic,
  PushGone,
  removeSubscription,
  sendPush,
  vapidAuthorization,
  vapidKeys,
} from "../src/project/web/push.ts";
import { projectBox } from "./project-helpers.ts";

const b64 = (text: string) => Buffer.from(text, "base64url");
const APPLE = "https://web.push.apple.com/QGuQyavXutnMH-example";
const config: WebConfig = {
  owner: "me@example.com",
  host: "hub.tail0000.ts.net",
  httpsPort: 8444,
  port: 7417,
  notify: { ntfy: null },
};

// RFC 8291 Appendix A.
const RFC = {
  plaintext: "When I grow up, I want to be a watermelon",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
};

const hmac = (key: Uint8Array, data: Uint8Array) => createHmac("sha256", key).update(data).digest();

// The device's side of RFC 8291, to read what casm sent.
function decrypt(message: Buffer, uaPrivate: Buffer, auth: Buffer): string {
  const salt = message.subarray(0, 16);
  const idlen = message[20]!;
  const asPublic = message.subarray(21, 21 + idlen);
  const ua = createECDH("prime256v1");
  ua.setPrivateKey(uaPrivate);
  const ikm = hmac(
    hmac(auth, ua.computeSecret(asPublic)),
    Buffer.concat([Buffer.from("WebPush: info\0"), ua.getPublicKey(), asPublic, Buffer.from([1])]),
  );
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01")).subarray(0, 12);
  const body = message.subarray(21 + idlen);
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(body.subarray(-16));
  const plain = Buffer.concat([decipher.update(body.subarray(0, -16)), decipher.final()]);
  assert.equal(plain.at(-1), 2, "the last record ends with the 0x02 delimiter");
  return plain.subarray(0, -1).toString("utf8");
}

test("encryptPayload follows RFC 8291 and the device can read it", () => {
  const device = createECDH("prime256v1");
  device.setPrivateKey(b64(RFC.uaPrivate));
  const uaPublic = device.getPublicKey().toString("base64url");
  const as = createECDH("prime256v1");
  as.setPrivateKey(b64(RFC.asPrivate));
  const message = encryptPayload(
    { p256dh: uaPublic, auth: RFC.auth },
    Buffer.from(RFC.plaintext),
    b64(RFC.salt),
    as,
  );
  assert.deepEqual(message.subarray(0, 16), b64(RFC.salt));
  assert.equal(message.readUInt32BE(16), 4096);
  assert.equal(message[20], 65);
  assert.deepEqual(message.subarray(21, 86), as.getPublicKey());
  assert.deepEqual(
    message.subarray(86),
    b64("8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ"),
  );
  assert.equal(decrypt(message, b64(RFC.uaPrivate), b64(RFC.auth)), RFC.plaintext);
  // A fresh key and salt each time.
  const again = encryptPayload({ p256dh: uaPublic, auth: RFC.auth }, Buffer.from("x"));
  assert.equal(decrypt(again, b64(RFC.uaPrivate), b64(RFC.auth)), "x");
});

test("the VAPID key is made once, kept 0600, and signs a JWT for the push service", () => {
  const box = projectBox();
  try {
    const keys = vapidKeys(box.dir);
    const path = join(box.dir, "web", "vapid.json");
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.deepEqual(vapidKeys(box.dir), keys);
    assert.equal(b64(keys.publicKey).length, 65);
    const now = 1_800_000_000_000;
    const header = vapidAuthorization(keys, APPLE, now);
    const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header);
    assert.ok(match, header);
    const [, h, c, s, k] = match;
    assert.equal(k, keys.publicKey);
    const claims = JSON.parse(b64(c!).toString("utf8"));
    assert.deepEqual(claims, {
      aud: "https://web.push.apple.com",
      exp: now / 1000 + 12 * 3600,
      sub: "mailto:casm@example.com",
    });
    const publicKey = createPublicKey({
      key: { kty: "EC", crv: "P-256", x: keys.privateKey.x!, y: keys.privateKey.y! },
      format: "jwk",
    });
    assert.ok(
      verify(
        "sha256",
        Buffer.from(`${h}.${c}`),
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        b64(s!),
      ),
    );
    // The public key and the claims never carry the private half.
    assert.doesNotMatch(header, new RegExp(keys.privateKey.d!));
  } finally {
    box.cleanup();
  }
});

test("subscriptions go only to push services, are kept 0600, and replace the same device", () => {
  const box = projectBox();
  const ua = createECDH("prime256v1");
  const p256dh = ua.generateKeys().toString("base64url");
  const auth = Buffer.alloc(16, 7).toString("base64url");
  try {
    for (const endpoint of [
      "http://web.push.apple.com/x",
      "https://127.0.0.1/x",
      "https://ntfy.example/x",
      "https://web.push.apple.com:8443/x",
      "https://evil.example/?web.push.apple.com",
    ])
      assert.throws(() => addSubscription(box.dir, { endpoint, keys: { p256dh, auth } }), endpoint);
    assert.throws(() =>
      addSubscription(box.dir, { endpoint: APPLE, keys: { p256dh: "AAAA", auth } }),
    );
    assert.throws(() => addSubscription(box.dir, { endpoint: APPLE, keys: { p256dh } }));
    addSubscription(box.dir, { endpoint: APPLE, keys: { p256dh, auth } });
    addSubscription(box.dir, { endpoint: APPLE, keys: { p256dh, auth } });
    addSubscription(box.dir, {
      endpoint: "https://fcm.googleapis.com/fcm/send/abc",
      keys: { p256dh, auth },
    });
    assert.equal(statSync(join(box.dir, "web", "push.json")).mode & 0o777, 0o600);
    assert.deepEqual(
      listSubscriptions(box.dir).map((s) => s.endpoint),
      [APPLE, "https://fcm.googleapis.com/fcm/send/abc"],
    );
    for (let i = 0; i < 12; i += 1)
      addSubscription(box.dir, {
        endpoint: `https://web.push.apple.com/device-${i}`,
        keys: { p256dh, auth },
      });
    assert.equal(listSubscriptions(box.dir).length, 10);
    assert.equal(
      listSubscriptions(box.dir).at(-1)!.endpoint,
      "https://web.push.apple.com/device-11",
    );
    assert.equal(removeSubscription(box.dir, "https://web.push.apple.com/device-11"), true);
    assert.equal(removeSubscription(box.dir, "https://web.push.apple.com/device-11"), false);
  } finally {
    box.cleanup();
  }
});

test("sendPush posts an encrypted body with VAPID; 404 and 410 mean the device is gone", async () => {
  const box = projectBox();
  const ua = createECDH("prime256v1");
  const p256dh = ua.generateKeys().toString("base64url");
  const authSecret = Buffer.alloc(16, 3);
  try {
    const keys = vapidKeys(box.dir);
    const subscription = addSubscription(box.dir, {
      endpoint: APPLE,
      keys: { p256dh, auth: authSecret.toString("base64url") },
    });
    const calls: { url: string; init: RequestInit }[] = [];
    let status = 201;
    const fetch = async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return { status };
    };
    const message = {
      title: "casm",
      body: "demo: カード — 題",
      url: "https://h/#/p/demo",
      tag: "x",
    };
    await sendPush(keys, subscription, message, { fetch });
    const headers = calls[0]!.init.headers as Record<string, string>;
    assert.equal(calls[0]!.url, APPLE);
    assert.equal(calls[0]!.init.redirect, "error");
    assert.equal(headers["Content-Encoding"], "aes128gcm");
    assert.equal(headers.TTL, "86400");
    assert.match(headers.Authorization!, /^vapid t=.+, k=/);
    assert.match(headers.Topic!, /^[A-Za-z0-9_-]{32}$/);
    const body = Buffer.from(calls[0]!.init.body as Uint8Array);
    assert.doesNotMatch(body.toString("latin1"), /demo/);
    assert.deepEqual(JSON.parse(decrypt(body, ua.getPrivateKey(), authSecret)), message);
    for (const gone of [404, 410]) {
      status = gone;
      await assert.rejects(sendPush(keys, subscription, message, { fetch }), PushGone);
    }
    status = 500;
    await assert.rejects(sendPush(keys, subscription, message, { fetch }), /500/);
  } finally {
    box.cleanup();
  }
});

test("pushSenders sends nothing without devices and makes no key", async () => {
  const box = projectBox();
  try {
    assert.deepEqual(pushSenders(box.dir)(), []);
    // No key is made until a device subscribes.
    assert.throws(() => statSync(join(box.dir, "web", "vapid.json")));
  } finally {
    box.cleanup();
  }
});

const decision = (over: Partial<Decision> & Pick<Decision, "id" | "kind">): Decision =>
  ({ thread: "t-1", title: "題", reason: "r", stage: "review", ...over }) as Decision;

// A question the coordinator puts to the person: notified at once.
const coordCard = (question: string) => ({
  kind: "ask",
  origin: "agent" as const,
  thread: COORD,
  question,
  options: [
    { label: "a", consequence: "x" },
    { label: "b", consequence: "y" },
  ],
  recommended: 0,
});

test("newDecisions notices only items newly added to the decision queue", () => {
  const items = [
    decision({ id: "delivery:t-1", kind: "delivery", thread: "t-1", title: "納品する題" }),
    decision({ id: "stop:t-2", kind: "stop", thread: "t-2", stage: "paused" }),
    decision({ id: "stop:t-3", kind: "stop", thread: "t-3", stage: "failed" }),
    decision({ id: "ssh:t-4", kind: "stop", thread: "t-4", stage: "ssh_locked" }),
    { ...decision({ id: "c-9", kind: "ask", thread: "t-5" }), card: {} } as Decision,
    decision({ id: "stop:x", kind: "stop", thread: null }),
  ];
  assert.deepEqual(newDecisions("demo", items, ["stop:t-2"], new Set(["t-3"])), [
    { project: "demo", thread: "t-1", kind: "delivery", title: "納品する題", id: "delivery:t-1" },
  ]);
  assert.deepEqual(
    newDecisions("demo", items, [], new Set()).map((n) => `${n.thread}/${n.kind}`),
    ["t-1/delivery", "t-2/stop", "t-3/stop"],
  );
});

test("notifyOnce sends each notice to every channel, and a failing one does not repeat the others", async () => {
  const box = projectBox();
  try {
    const good: string[] = [];
    let bad = 0;
    const ok: Sender = async (body, _click, tag) => void good.push(`${tag} ${body}`);
    const failing: Sender = async () => {
      bad += 1;
      throw new Error("down");
    };
    const channels = { senders: () => [ok, failing] };
    const quiet = { wait: async () => {}, log: () => {} };
    await notifyOnce(box.dir, config, channels, quiet);
    appendEvents(box.dir, "demo", () => [
      coordCard("SECRET QUESTION"),
    ]);
    await notifyOnce(box.dir, config, channels, quiet);
    assert.deepEqual(good, ["demo/coord カードに答えてください — 調整役（demo）"]);
    assert.equal(bad, 3);
    const state = JSON.parse(readFileSync(join(box.dir, "web", "notify.json"), "utf8"));
    assert.ok(Array.isArray(state.projects.demo.decisions));
  } finally {
    box.cleanup();
  }
});

test("corrupt push storage and arbitrary errors never expose their contents", (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  vapidKeys(box.dir);
  writeFileSync(join(box.dir, "web", "vapid.json"), "SECRET fragment");
  assert.throws(() => vapidKeys(box.dir), { message: "invalid JSON in vapid.json" });
  assert.equal(pushDiagnostic(new Error("SECRET")), "push failed");
});

test("403 logs only the provider reason and retires the subscription without retry", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const p256dh = createECDH("prime256v1").generateKeys().toString("base64url");
  addSubscription(box.dir, { endpoint: APPLE, keys: { p256dh, auth: RFC.auth } });
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ reason: "BadJwtToken", detail: "SECRET" }, { status: 403 }),
  );
  const logs: string[] = [];
  const run = () =>
    notifyOnce(
      box.dir,
      config,
      { senders: pushSenders(box.dir) },
      {
        log: (line) => void logs.push(line),
        wait: async () => assert.fail("unexpected retry"),
      },
    );
  await run();
  appendEvents(box.dir, "demo", () => [
    coordCard("SECRET"),
    { ...coordCard("next"), thread: "t-0123abcd" },
  ]);
  await run();
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(listSubscriptions(box.dir), []);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /403 \(BadJwtToken\)/);
  assert.doesNotMatch(logs[0]!, /SECRET|apple|example/);
});

test("a new review head replaces an existing decision without repeating legacy ids", () => {
  const item = decision({
    id: "delivery:t-1",
    kind: "delivery",
    review: { head: "new", at: "now", checks: "" },
  });
  const count = (id: string) => newDecisions("demo", [item], [id], new Set()).length;
  assert.equal(count("delivery:t-1"), 0);
  assert.equal(count("delivery:t-1@new"), 0);
  assert.equal(count("delivery:t-1@old"), 1);
});

test("idle passes skip projects and returning devices do not receive a backlog", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const path = join(box.dir, "web", "notify.json");
  const idle = { senders: () => [] };
  await notifyOnce(box.dir, config, idle);
  assert.throws(() => statSync(path), { code: "ENOENT" });
  const send: Sender = async () => assert.fail("unexpected notification");
  await notifyOnce(box.dir, config, send);
  await notifyOnce(box.dir, config, idle);
  appendEvents(box.dir, "demo", () => [
    coordCard("old"),
  ]);
  await notifyOnce(box.dir, config, send, {
    log: (line) => assert.fail(line),
    wait: async () => {},
  });
});
