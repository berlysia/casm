import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertionCredential,
  assertionOptions,
  fromBase64url,
  registrationCredential,
  registrationOptions,
  toBase64url,
} from "../src/project/web/client/model/webauthn.ts";
import type { ChallengeResponse, EnrollOptionsResponse } from "../src/project/web/server.ts";

test("base64url converts every byte and removes padding", () => {
  const all = Uint8Array.from({ length: 256 }, (_, byte) => byte);
  assert.equal(toBase64url(Uint8Array.of(251, 255)), "-_8");
  assert.equal(toBase64url(new Uint8Array()), "");
  assert.deepEqual(fromBase64url("-_8="), Uint8Array.of(251, 255));
  assert.deepEqual(fromBase64url(toBase64url(all)), all);
  assert.deepEqual(fromBase64url(""), new Uint8Array());
  assert.equal(toBase64url(Uint8Array.of(1, 251, 255, 2).subarray(1, 3)), "-_8");
  assert.throws(() => fromBase64url("*"));
});

test("assertion options decode the challenge and allowed credential IDs", () => {
  const json: ChallengeResponse = {
    challenge: "-_8",
    rpId: "box.example.test",
    allowCredentials: [{ id: "AQ", type: "public-key" }],
  };
  assert.deepEqual(assertionOptions(json), {
    challenge: Uint8Array.of(251, 255),
    rpId: "box.example.test",
    allowCredentials: [{ id: Uint8Array.of(1), type: "public-key" }],
    userVerification: "required",
    timeout: 60000,
  });
  assert.deepEqual(assertionOptions({ ...json, allowCredentials: [] }).allowCredentials, []);
  assert.equal(json.allowCredentials[0]?.id, "AQ");
});

test("registration options decode the challenge, user ID and excluded credential IDs", () => {
  const json: EnrollOptionsResponse = {
    challenge: "-_8",
    rp: { id: "box.example.test", name: "casm" },
    user: { id: "bWU", name: "me", displayName: "me" },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
    authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
    attestation: "none",
    excludeCredentials: [{ id: "Ag", type: "public-key" }],
  };
  assert.deepEqual(registrationOptions(json), {
    ...json,
    challenge: Uint8Array.of(251, 255),
    user: { ...json.user, id: Uint8Array.of(109, 101) },
    excludeCredentials: [{ id: Uint8Array.of(2), type: "public-key" }],
  });
  assert.equal(json.user.id, "bWU");
});

test("assertion and registration credentials contain the encoded fields the server accepts", () => {
  const id = "dgvzda";
  const clientDataJSON = Uint8Array.of(1).buffer;
  const assertion = {
    id,
    response: {
      clientDataJSON,
      authenticatorData: Uint8Array.of(2).buffer,
      signature: Uint8Array.of(251, 255).buffer,
      userHandle: Uint8Array.of(3).buffer,
    },
  };
  assert.deepEqual(assertionCredential(assertion), {
    id,
    response: { clientDataJSON: "AQ", authenticatorData: "Ag", signature: "-_8" },
  });
  assert.deepEqual(
    registrationCredential({
      id,
      response: { clientDataJSON, attestationObject: Uint8Array.of(3).buffer },
    }),
    { id, response: { clientDataJSON: "AQ", attestationObject: "Aw" } },
  );
});
