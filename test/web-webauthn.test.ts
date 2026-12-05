import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { verifyAssertion, verifyRegistration, WebAuthnError } from "../src/project/web/webauthn.ts";
import type { StoredCredential } from "../src/project/web/webauthn.ts";
import { SoftAuthenticator } from "./soft-authenticator.ts";
import type { Tamper } from "./soft-authenticator.ts";

const RP = "hub.tail0000.ts.net";
const ORIGIN = `https://${RP}:8444`;
const expected = (challenge: string) => ({ challenge, origin: ORIGIN, rpId: RP });

function enrolled(signCount = 0): [SoftAuthenticator, StoredCredential] {
  const auth = new SoftAuthenticator(RP, ORIGIN, { signCount });
  const reg = auth.register("reg-challenge");
  const stored = verifyRegistration({ id: reg.id, ...reg.response }, expected("reg-challenge"));
  return [auth, stored];
}
function assertWith(auth: SoftAuthenticator, stored: StoredCredential, tamper: Tamper = {}) {
  const a = auth.assert("get-challenge", tamper);
  return verifyAssertion({ id: a.id, ...a.response }, expected("get-challenge"), stored);
}

test("a registration gives the credential id and an ES256 public key", () => {
  const [auth, stored] = enrolled();
  assert.equal(stored.id, auth.credentialId);
  assert.match(stored.publicKeyPem, /BEGIN PUBLIC KEY/);
  assert.equal(stored.signCount, 0);
});

for (const [name, tamper, step] of [
  ["wrong type", { type: "webauthn.get" }, /type/],
  ["wrong challenge", { challenge: "other" }, /challenge/],
  ["wrong origin", { origin: "https://evil.example" }, /origin/],
  ["cross origin", { crossOrigin: true }, /cross-origin/],
  ["wrong rp id", { rpId: "evil.example" }, /rpIdHash/],
  ["no user presence", { flags: 0x04 | 0x40 }, /not present/],
  ["no user verification", { flags: 0x01 | 0x40 }, /not verified/],
] as [string, Tamper, RegExp][]) {
  test(`registration is refused: ${name}`, () => {
    const auth = new SoftAuthenticator(RP, ORIGIN);
    const reg = auth.register("reg-challenge", tamper);
    assert.throws(
      () => verifyRegistration({ id: reg.id, ...reg.response }, expected("reg-challenge")),
      (error: unknown) => error instanceof WebAuthnError && step.test(error.message),
    );
  });
}

test("registration is refused when the response id is not the attested one", () => {
  const auth = new SoftAuthenticator(RP, ORIGIN);
  const reg = auth.register("reg-challenge");
  assert.throws(
    () => verifyRegistration({ ...reg.response, id: "AAAA" }, expected("reg-challenge")),
    WebAuthnError,
  );
});

test("an assertion from the registered key verifies (signCount 0 stays 0)", () => {
  const [auth, stored] = enrolled();
  assert.equal(assertWith(auth, stored), 0);
  assert.equal(assertWith(auth, stored), 0);
});

for (const [name, tamper, step] of [
  ["wrong type", { type: "webauthn.create" }, /type/],
  ["wrong challenge", { challenge: "other" }, /challenge/],
  ["wrong origin", { origin: "https://hub.tail0000.ts.net" }, /origin/],
  ["cross origin", { crossOrigin: true }, /cross-origin/],
  ["wrong rp id", { rpId: "evil.example" }, /rpIdHash/],
  ["no user presence", { flags: 0x04 }, /not present/],
  ["no user verification", { flags: 0x01 }, /not verified/],
  ["bad signature", { badSignature: true }, /7\.2\.20/],
  ["another key", { otherKey: true }, /7\.2\.20/],
] as [string, Tamper, RegExp][]) {
  test(`assertion is refused: ${name}`, () => {
    const [auth, stored] = enrolled();
    assert.throws(
      () => assertWith(auth, stored, tamper),
      (error: unknown) => error instanceof WebAuthnError && step.test(error.message),
    );
  });
}

test("an assertion for another credential is refused", () => {
  const [, stored] = enrolled();
  const [other] = enrolled();
  assert.throws(() => assertWith(other, stored), /7\.2\.7/);
});

test("a counter that does not increase is refused once counting started", () => {
  const [auth, stored] = enrolled(5);
  const next = assertWith(auth, stored);
  assert.equal(next, 6);
  assert.throws(() => assertWith(auth, { ...stored, signCount: 6 }, { signCount: 6 }), /7\.2\.21/);
});

test("the same answers as @simplewebauthn/server for registration and assertion", async () => {
  const auth = new SoftAuthenticator(RP, ORIGIN, { signCount: 1 });
  const challenge = Buffer.from("cross-check challenge").toString("base64url");
  const reg = auth.register(challenge);
  const ours = verifyRegistration({ id: reg.id, ...reg.response }, expected(challenge));
  const theirs = await verifyRegistrationResponse({
    response: reg,
    expectedChallenge: challenge,
    expectedOrigin: ORIGIN,
    expectedRPID: RP,
    requireUserVerification: true,
  });
  assert.equal(theirs.verified, true);
  assert.equal(theirs.registrationInfo!.credential.id, ours.id);
  const credential = {
    id: ours.id,
    publicKey: theirs.registrationInfo!.credential.publicKey,
    counter: ours.signCount,
  };
  for (const tamper of [
    {},
    { badSignature: true },
    { otherKey: true },
    { flags: 0x01 },
  ] as Tamper[]) {
    const a = auth.assert(challenge, tamper);
    let oursOk = true;
    try {
      verifyAssertion({ id: a.id, ...a.response }, expected(challenge), ours);
    } catch {
      oursOk = false;
    }
    let theirsOk = true;
    try {
      theirsOk = (
        await verifyAuthenticationResponse({
          response: a,
          expectedChallenge: challenge,
          expectedOrigin: ORIGIN,
          expectedRPID: RP,
          credential,
          requireUserVerification: true,
        })
      ).verified;
    } catch {
      theirsOk = false;
    }
    assert.equal(oursOk, theirsOk, JSON.stringify(tamper));
  }
});
