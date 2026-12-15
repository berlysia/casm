// Web Push for the person's devices (the window added to the Home Screen on iOS, or a desktop
// browser). The VAPID key pair is made on first use and kept in web/vapid.json (0600); the
// devices' subscriptions are kept in web/push.json (0600). Each message is encrypted for the
// device (RFC 8291, aes128gcm), so the push service sees only where and when, not the text.
// Only node:crypto is used.
import {
  createECDH,
  createHmac,
  createCipheriv,
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import type { ECDH, JsonWebKey } from "node:crypto";
import { basename, join } from "node:path";
import { acquireKeyedLock, atomicWrite, failure, isMissing, privateRead } from "../../state.ts";
import { webDir } from "./config.ts";

export type PushSubscriptionRecord = {
  endpoint: string;
  p256dh: string;
  auth: string;
  createdAt: string;
};
type VapidKeys = { publicKey: string; privateKey: JsonWebKey };

const MAX_SUBSCRIPTIONS = 10;
const TTL_SECONDS = 24 * 60 * 60;
// The VAPID contact claim. A generic address: the push service must not learn who runs casm.
const SUBJECT = "mailto:casm@example.com";
// Only the browsers' push services are sent to, so a stored endpoint cannot point casm web at
// an arbitrary host.
const PUSH_HOSTS = [
  /^web\.push\.apple\.com$/,
  /^[a-z0-9-]+\.push\.apple\.com$/,
  /^fcm\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^[a-z0-9-]+\.notify\.windows\.com$/,
];

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");
const vapidPath = (dir: string): string => join(webDir(dir), "vapid.json");
const subscriptionsPath = (dir: string): string => join(webDir(dir), "push.json");

function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(privateRead(path)) as T;
  } catch (error) {
    if (isMissing(error as NodeJS.ErrnoException)) return fallback;
    if (error instanceof SyntaxError) throw new PushFailure(`invalid JSON in ${basename(path)}`);
    throw error;
  }
}

function locked<T>(dir: string, run: () => T): T {
  const release = acquireKeyedLock(dir, "web-push");
  try {
    return run();
  } finally {
    release();
  }
}

// Made once and kept; a new key would end every device's subscription.
export function vapidKeys(dir: string): VapidKeys {
  return locked(dir, () => {
    const stored = readJson<VapidKeys | undefined>(vapidPath(dir), undefined);
    if (stored && typeof stored.publicKey === "string" && stored.privateKey?.d) return stored;
    if (stored !== undefined) throw new PushFailure("invalid keys in vapid.json");
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const keys: VapidKeys = {
      publicKey: b64(publicKey.export({ format: "der", type: "spki" }).subarray(-65)),
      privateKey: privateKey.export({ format: "jwk" }),
    };
    atomicWrite(vapidPath(dir), `${JSON.stringify(keys)}\n`);
    return keys;
  });
}

export function vapidPublicKey(dir: string): string {
  return vapidKeys(dir).publicKey;
}

export function listSubscriptions(dir: string): PushSubscriptionRecord[] {
  const list = readJson<unknown>(subscriptionsPath(dir), []);
  return Array.isArray(list) ? (list as PushSubscriptionRecord[]) : [];
}

function checkEndpoint(endpoint: unknown): string {
  if (typeof endpoint !== "string" || endpoint.length > 2048)
    throw failure(2, "endpoint must be a push service URL");
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw failure(2, "endpoint must be a push service URL");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port)
    throw failure(2, "endpoint must be an https push service URL");
  if (!PUSH_HOSTS.some((host) => host.test(url.hostname)))
    throw failure(2, "このブラウザの通知の送り先には対応していません");
  return url.href;
}

function checkKey(value: unknown, bytes: number, name: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+={0,2}$/.test(value))
    throw failure(2, `${name} must be base64url`);
  const raw = Buffer.from(value, "base64url");
  if (raw.length !== bytes) throw failure(2, `${name} must be ${bytes} bytes`);
  if (name === "p256dh" && raw[0] !== 4) throw failure(2, "p256dh must be an uncompressed point");
  return b64(raw);
}

// Adds the device or refreshes its keys; the oldest is dropped past MAX_SUBSCRIPTIONS.
export function addSubscription(
  dir: string,
  input: { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } },
  now = new Date(),
): PushSubscriptionRecord {
  const record: PushSubscriptionRecord = {
    endpoint: checkEndpoint(input.endpoint),
    p256dh: checkKey(input.keys?.p256dh, 65, "p256dh"),
    auth: checkKey(input.keys?.auth, 16, "auth"),
    createdAt: now.toISOString(),
  };
  return locked(dir, () => {
    const list = listSubscriptions(dir).filter((s) => s.endpoint !== record.endpoint);
    list.push(record);
    atomicWrite(subscriptionsPath(dir), `${JSON.stringify(list.slice(-MAX_SUBSCRIPTIONS))}\n`);
    return record;
  });
}

export function removeSubscription(dir: string, endpoint: unknown): boolean {
  if (typeof endpoint !== "string") throw failure(2, "endpoint is required");
  return locked(dir, () => {
    const list = listSubscriptions(dir);
    const kept = list.filter((s) => s.endpoint !== endpoint);
    if (kept.length === list.length) return false;
    atomicWrite(subscriptionsPath(dir), `${JSON.stringify(kept)}\n`);
    return true;
  });
}

const hmac = (key: Uint8Array, data: Uint8Array): Buffer =>
  createHmac("sha256", key).update(data).digest();

// RFC 8291 / RFC 8188: one aes128gcm record with the sender's public key as the key id.
export function encryptPayload(
  subscription: Pick<PushSubscriptionRecord, "p256dh" | "auth">,
  plaintext: Uint8Array,
  salt: Uint8Array = randomBytes(16),
  ecdh?: ECDH,
): Buffer {
  const uaPublic = Buffer.from(subscription.p256dh, "base64url");
  const authSecret = Buffer.from(subscription.auth, "base64url");
  const local = ecdh ?? createECDH("prime256v1");
  if (!ecdh) local.generateKeys();
  const asPublic = local.getPublicKey();
  const shared = local.computeSecret(uaPublic);
  const prkKey = hmac(authSecret, shared);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01")).subarray(0, 12);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([
    cipher.update(Buffer.concat([plaintext, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const header = Buffer.alloc(21);
  Buffer.from(salt).copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, body]);
}

// RFC 8292: a JWT for the push service's origin, signed with the VAPID key.
export function vapidAuthorization(keys: VapidKeys, endpoint: string, now: number): string {
  const audience = new URL(endpoint).origin;
  const header = b64(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64(
    Buffer.from(
      JSON.stringify({ aud: audience, exp: Math.floor(now / 1000) + 12 * 3600, sub: SUBJECT }),
    ),
  );
  const key = createPrivateKey({ key: keys.privateKey, format: "jwk" });
  const signature = sign("sha256", Buffer.from(`${header}.${claims}`), {
    key,
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${header}.${claims}.${b64(signature)}, k=${keys.publicKey}`;
}

export type PushMessage = { title: string; body: string; url: string; tag: string };
type PushResponse = { status: number; text?: () => Promise<string> };
export type PushFetch = (url: string, init: RequestInit) => Promise<PushResponse>;
export class PushFailure extends Error {}
export class PushGone extends PushFailure {}
export class PushForbidden extends PushFailure {}

export function pushDiagnostic(error: unknown): string {
  if (error instanceof PushFailure) return error.message;
  if (error instanceof Error && error.name === "TimeoutError") return "push timed out";
  return "push failed";
}

// Only short provider reasons, never the raw response, endpoint or exception.
async function rejection(response: PushResponse): Promise<string> {
  const status = `push service answered ${response.status}`;
  try {
    const text = await response.text?.();
    if (!text || text.length > 4096) return status;
    const data = JSON.parse(text);
    const reason = data?.reason ?? data?.error?.status ?? data?.error ?? data?.message;
    if (
      typeof reason === "string" &&
      /^[A-Za-z][A-Za-z0-9_ -]{0,63}$/.test(reason) &&
      !/[A-Za-z0-9_-]{32}/.test(reason)
    )
      return `${status} (${reason})`;
  } catch {
    // An unreadable reason must not obscure the HTTP status.
  }
  return status;
}

// Sends one message to one device. Throws PushGone when the device has ended the subscription.
export async function sendPush(
  keys: VapidKeys,
  subscription: PushSubscriptionRecord,
  message: PushMessage,
  options: { fetch?: PushFetch; now?: number } = {},
): Promise<void> {
  const endpoint = checkEndpoint(subscription.endpoint);
  const send = options.fetch ?? ((url, init) => fetch(url, init));
  const response = await send(endpoint, {
    method: "POST",
    redirect: "error",
    headers: {
      Authorization: vapidAuthorization(keys, endpoint, options.now ?? Date.now()),
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: String(TTL_SECONDS),
      Urgency: "high",
      Topic: b64(createHash("sha256").update(message.tag).digest()).slice(0, 32),
    },
    body: new Uint8Array(encryptPayload(subscription, Buffer.from(JSON.stringify(message)))),
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status >= 200 && response.status < 300) return;
  const detail = await rejection(response);
  if (response.status === 404 || response.status === 410) throw new PushGone(detail);
  if (response.status === 403) throw new PushForbidden(detail);
  throw new PushFailure(detail);
}
