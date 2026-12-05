// Registered passkeys (web/credentials.json) and one-time enroll tokens (web/enroll.json, only
// their SHA-256 is kept). Both files are 0600 under the 0700 state directory and change under a lock.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { acquireKeyedLock, atomicWrite, failure, isMissing, privateRead } from "../../state.ts";
import { webDir } from "./config.ts";
import type { StoredCredential } from "./webauthn.ts";

export type Credential = StoredCredential & { name: string; createdAt: string };
type Pending = { sha256: string; expiresAt: string };

export const ENROLL_TTL_MS = 10 * 60 * 1000;

function readJson<T>(path: string, empty: T): T {
  try {
    return JSON.parse(privateRead(path)) as T;
  } catch (error) {
    if (isMissing(error as NodeJS.ErrnoException)) return empty;
    throw error;
  }
}
function locked<T>(dir: string, run: () => T): T {
  const release = acquireKeyedLock(dir, "web-credentials");
  try {
    return run();
  } finally {
    release();
  }
}
const credentialsPath = (dir: string): string => join(webDir(dir), "credentials.json");
const enrollPath = (dir: string): string => join(webDir(dir), "enroll.json");
const digest = (token: string): string => createHash("sha256").update(token).digest("hex");

export function listCredentials(dir: string): Credential[] {
  return readJson<Credential[]>(credentialsPath(dir), []);
}
export function addCredential(dir: string, credential: Credential): void {
  locked(dir, () => {
    const list = listCredentials(dir);
    if (list.some((c) => c.id === credential.id)) throw failure(2, "Passkey already registered");
    atomicWrite(credentialsPath(dir), `${JSON.stringify([...list, credential], null, 2)}\n`);
  });
}
export function updateSignCount(dir: string, id: string, signCount: number): void {
  locked(dir, () => {
    const list = listCredentials(dir).map((c) => (c.id === id ? { ...c, signCount } : c));
    atomicWrite(credentialsPath(dir), `${JSON.stringify(list, null, 2)}\n`);
  });
}
// Removes the passkeys whose id starts with prefix (at least 8 characters); returns the removed.
export function revokeCredential(dir: string, prefix: string): Credential[] {
  if (prefix.length < 8) throw failure(2, "Give at least 8 characters of the passkey id");
  return locked(dir, () => {
    const list = listCredentials(dir);
    const removed = list.filter((c) => c.id.startsWith(prefix));
    if (removed.length === 0) throw failure(2, `No passkey starts with ${prefix}`);
    if (removed.length > 1) throw failure(2, `${prefix} matches ${removed.length} passkeys`);
    atomicWrite(
      credentialsPath(dir),
      `${JSON.stringify(
        list.filter((c) => !removed.includes(c)),
        null,
        2,
      )}\n`,
    );
    return removed;
  });
}

export function createEnrollToken(dir: string, now = Date.now()): string {
  const token = randomBytes(32).toString("base64url");
  locked(dir, () => {
    const live = readJson<Pending[]>(enrollPath(dir), []).filter(
      (p) => Date.parse(p.expiresAt) > now,
    );
    live.push({ sha256: digest(token), expiresAt: new Date(now + ENROLL_TTL_MS).toISOString() });
    atomicWrite(enrollPath(dir), `${JSON.stringify(live)}\n`);
  });
  return token;
}
function matches(pending: Pending, token: string): boolean {
  const a = Buffer.from(pending.sha256, "hex");
  const b = Buffer.from(digest(token), "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}
// Whether the token is live, without using it up (the registration options call).
export function enrollTokenLive(dir: string, token: string, now = Date.now()): boolean {
  return readJson<Pending[]>(enrollPath(dir), []).some(
    (p) => Date.parse(p.expiresAt) > now && matches(p, token),
  );
}
// Uses the token up; false when it was unknown, used or expired.
export function consumeEnrollToken(dir: string, token: string, now = Date.now()): boolean {
  return locked(dir, () => {
    const all = readJson<Pending[]>(enrollPath(dir), []);
    const live = all.filter((p) => Date.parse(p.expiresAt) > now);
    const hit = live.find((p) => matches(p, token));
    atomicWrite(enrollPath(dir), `${JSON.stringify(live.filter((p) => p !== hit))}\n`);
    return hit !== undefined;
  });
}
