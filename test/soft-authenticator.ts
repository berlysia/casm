// A software WebAuthn authenticator for tests: ES256 keys from node:crypto, "none" attestation,
// and knobs to break each field the relying party checks.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";

// Minimal CBOR encoder for what a "none" attestation object and a COSE key need.
type Cbor = number | string | Uint8Array | Map<Cbor, Cbor>;
function head(major: number, value: number): Buffer {
  if (value < 24) return Buffer.from([(major << 5) | value]);
  if (value < 0x100) return Buffer.from([(major << 5) | 24, value]);
  const b = Buffer.alloc(3);
  b[0] = (major << 5) | 25;
  b.writeUInt16BE(value, 1);
  return b;
}
export function encodeCbor(value: Cbor): Buffer {
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === "string") {
    const bytes = Buffer.from(value, "utf8");
    return Buffer.concat([head(3, bytes.length), bytes]);
  }
  if (value instanceof Uint8Array) return Buffer.concat([head(2, value.length), value]);
  const parts = [head(5, value.size)];
  for (const [k, v] of value) parts.push(encodeCbor(k), encodeCbor(v));
  return Buffer.concat(parts);
}

const sha256 = (data: Uint8Array | string): Buffer => createHash("sha256").update(data).digest();
const b64 = (data: Uint8Array | string): string => Buffer.from(data).toString("base64url");

export type Tamper = {
  type?: string;
  challenge?: string;
  origin?: string;
  crossOrigin?: boolean;
  rpId?: string;
  flags?: number;
  signCount?: number;
  // Flip a byte of the signature.
  badSignature?: boolean;
  // Sign with another key.
  otherKey?: boolean;
};

export class SoftAuthenticator {
  readonly id: Buffer = randomBytes(16);
  private readonly privateKey: KeyObject;
  private readonly publicKey: KeyObject;
  signCount: number;
  readonly rpId: string;
  readonly origin: string;
  constructor(rpId: string, origin: string, options: { signCount?: number } = {}) {
    this.rpId = rpId;
    this.origin = origin;
    ({ privateKey: this.privateKey, publicKey: this.publicKey } = generateKeyPairSync("ec", {
      namedCurve: "P-256",
    }));
    this.signCount = options.signCount ?? 0;
  }
  get credentialId(): string {
    return b64(this.id);
  }

  private clientData(type: string, challenge: string, tamper: Tamper): Buffer {
    return Buffer.from(
      JSON.stringify({
        type: tamper.type ?? type,
        challenge: tamper.challenge ?? challenge,
        origin: tamper.origin ?? this.origin,
        crossOrigin: tamper.crossOrigin ?? false,
      }),
    );
  }
  private authData(tamper: Tamper, attested: Buffer | null): Buffer {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(tamper.signCount ?? this.signCount);
    const flags = tamper.flags ?? 0x01 | 0x04 | (attested === null ? 0 : 0x40);
    return Buffer.concat([
      sha256(tamper.rpId ?? this.rpId),
      Buffer.from([flags]),
      count,
      attested ?? Buffer.alloc(0),
    ]);
  }

  register(challenge: string, tamper: Tamper = {}) {
    const jwk = this.publicKey.export({ format: "jwk" });
    const cose = encodeCbor(
      new Map<Cbor, Cbor>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x!, "base64url")],
        [-3, Buffer.from(jwk.y!, "base64url")],
      ]),
    );
    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(this.id.length);
    const attested = Buffer.concat([Buffer.alloc(16), idLength, this.id, cose]);
    const attestationObject = encodeCbor(
      new Map<Cbor, Cbor>([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", this.authData(tamper, attested)],
      ]),
    );
    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: "public-key" as const,
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64(this.clientData("webauthn.create", challenge, tamper)),
        attestationObject: b64(attestationObject),
      },
    };
  }

  // Signs an assertion; the counter moves on when it is non-zero (synced passkeys stay at 0).
  assert(challenge: string, tamper: Tamper = {}) {
    if (this.signCount !== 0) this.signCount += 1;
    const clientData = this.clientData("webauthn.get", challenge, tamper);
    const authData = this.authData(tamper, null);
    const key = tamper.otherKey
      ? generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey
      : this.privateKey;
    const signature = sign("sha256", Buffer.concat([authData, sha256(clientData)]), key);
    if (tamper.badSignature) signature[signature.length - 1]! ^= 0x01;
    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: "public-key" as const,
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64(clientData),
        authenticatorData: b64(authData),
        signature: b64(signature),
      },
    };
  }
}
