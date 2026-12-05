// WebAuthn for the casm web window: registering a passkey (ES256 only) and checking an assertion.
// The steps follow W3C WebAuthn Level 3, sections 7.1 (registration) and 7.2 (authentication);
// the comments name the step each check stands for. Attestation is not checked: who may register
// is decided by the one-time enroll token, not by the authenticator's maker.
import { createHash, createPublicKey, timingSafeEqual, verify } from "node:crypto";
import { decodeCbor, decodeCborPrefix } from "./cbor.ts";
import type { CborValue } from "./cbor.ts";

export type Expected = { challenge: string; origin: string; rpId: string };
export type StoredCredential = { id: string; publicKeyPem: string; signCount: number };
export type Assertion = {
  id: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
};
export type Registration = { id: string; clientDataJSON: string; attestationObject: string };

export class WebAuthnError extends Error {}
const fail = (step: string, why: string): never => {
  throw new WebAuthnError(`${step}: ${why}`);
};

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

export function fromBase64url(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) fail("input", "not base64url");
  return Buffer.from(value, "base64url");
}
const sha256 = (data: Uint8Array | string): Buffer => createHash("sha256").update(data).digest();
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

// Steps 7.1.5-7.1.11 / 7.2.11-7.2.15: the client data the browser signed over.
function checkClientData(raw: Buffer, type: string, expected: Expected, step: string): void {
  let data: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  try {
    data = JSON.parse(raw.toString("utf8")) as typeof data;
  } catch {
    return fail(step, "clientDataJSON is not JSON");
  }
  if (data.type !== type) fail(step, `type is not ${type}`);
  if (typeof data.challenge !== "string" || data.challenge !== expected.challenge)
    fail(step, "challenge does not match");
  if (data.origin !== expected.origin) fail(step, "origin does not match");
  if (data.crossOrigin === true) fail(step, "cross-origin request");
}

type AuthData = {
  rpIdHash: Buffer;
  flags: number;
  signCount: number;
  credentialId: Buffer | null;
  publicKey: CborValue | null;
};
function parseAuthData(raw: Buffer): AuthData {
  if (raw.length < 37) fail("authenticatorData", "too short");
  const flags = raw[32]!;
  const data: AuthData = {
    rpIdHash: raw.subarray(0, 32),
    flags,
    signCount: raw.readUInt32BE(33),
    credentialId: null,
    publicKey: null,
  };
  if ((flags & FLAG_AT) !== 0) {
    if (raw.length < 55) fail("authenticatorData", "attested credential data too short");
    const idLength = raw.readUInt16BE(53);
    if (raw.length < 55 + idLength) fail("authenticatorData", "credential id truncated");
    data.credentialId = raw.subarray(55, 55 + idLength);
    [data.publicKey] = decodeCborPrefix(raw, 55 + idLength);
  }
  return data;
}
// Steps 7.1.15-7.1.17 / 7.2.15-7.2.17: the relying party, user presence and user verification.
function checkAuthData(data: AuthData, expected: Expected, step: string): void {
  if (!sameBytes(data.rpIdHash, sha256(expected.rpId))) fail(step, "rpIdHash does not match");
  if ((data.flags & FLAG_UP) === 0) fail(step, "user not present");
  if ((data.flags & FLAG_UV) === 0) fail(step, "user not verified");
}

// COSE_Key (RFC 9053) for ES256: kty 2 (EC2), alg -7, crv 1 (P-256), x and y of 32 bytes.
function es256Pem(key: CborValue | null): string {
  if (!(key instanceof Map)) return fail("publicKey", "not a COSE key");
  const x = key.get(-2);
  const y = key.get(-3);
  if (key.get(1) !== 2 || key.get(3) !== -7 || key.get(-1) !== 1)
    fail("publicKey", "only ES256 (EC2, P-256) keys are accepted");
  if (
    !(x instanceof Uint8Array) ||
    !(y instanceof Uint8Array) ||
    x.length !== 32 ||
    y.length !== 32
  )
    fail("publicKey", "bad EC2 coordinates");
  return createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: Buffer.from(x as Uint8Array).toString("base64url"),
      y: Buffer.from(y as Uint8Array).toString("base64url"),
    },
    format: "jwk",
  })
    .export({ type: "spki", format: "pem" })
    .toString();
}

export function verifyRegistration(response: Registration, expected: Expected): StoredCredential {
  checkClientData(fromBase64url(response.clientDataJSON), "webauthn.create", expected, "7.1");
  let attestation: CborValue;
  try {
    attestation = decodeCbor(fromBase64url(response.attestationObject));
  } catch (error) {
    return fail("7.1.12", `attestationObject: ${(error as Error).message}`);
  }
  if (!(attestation instanceof Map)) return fail("7.1.12", "attestationObject is not a map");
  const authDataRaw = attestation.get("authData");
  if (!(authDataRaw instanceof Uint8Array)) return fail("7.1.12", "authData missing");
  const authData = parseAuthData(Buffer.from(authDataRaw));
  checkAuthData(authData, expected, "7.1");
  if (authData.credentialId === null) return fail("7.1", "no attested credential data");
  const id = authData.credentialId.toString("base64url");
  if (id !== response.id) fail("7.1", "credential id does not match the response id");
  return { id, publicKeyPem: es256Pem(authData.publicKey), signCount: authData.signCount };
}

// Returns the new signature counter to store.
export function verifyAssertion(
  assertion: Assertion,
  expected: Expected,
  credential: StoredCredential,
): number {
  // 7.2.5-7.2.7: the credential is one the person registered.
  if (assertion.id !== credential.id) fail("7.2.7", "credential is not registered");
  const clientData = fromBase64url(assertion.clientDataJSON);
  checkClientData(clientData, "webauthn.get", expected, "7.2");
  const authDataRaw = fromBase64url(assertion.authenticatorData);
  const authData = parseAuthData(authDataRaw);
  checkAuthData(authData, expected, "7.2");
  // 7.2.19-7.2.20: the signature over authenticatorData || SHA-256(clientDataJSON).
  const signed = Buffer.concat([authDataRaw, sha256(clientData)]);
  let ok = false;
  try {
    ok = verify(
      "sha256",
      signed,
      { key: credential.publicKeyPem, dsaEncoding: "der" },
      fromBase64url(assertion.signature),
    );
  } catch {
    ok = false;
  }
  if (!ok) fail("7.2.20", "signature does not verify");
  // 7.2.21: synced passkeys report 0 every time; only compare when either side is non-zero.
  if (
    (authData.signCount !== 0 || credential.signCount !== 0) &&
    authData.signCount <= credential.signCount
  )
    fail("7.2.21", "signature counter did not increase (cloned authenticator?)");
  return authData.signCount;
}
