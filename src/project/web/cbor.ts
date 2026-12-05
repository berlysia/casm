// The part of CBOR (RFC 8949) that a WebAuthn registration needs: the attestation object and the
// COSE public key inside it. Definite lengths only; anything else is refused.
export type CborValue =
  | number
  | bigint
  | string
  | Uint8Array
  | boolean
  | null
  | CborValue[]
  | Map<CborValue, CborValue>;

const MAX_DEPTH = 8;

export function decodeCbor(bytes: Uint8Array): CborValue {
  const [value, end] = decodeAt(bytes, 0, 0);
  if (end !== bytes.length) throw new Error("CBOR: trailing bytes");
  return value;
}
// Decodes one item and returns where it ended, so a caller can read an item followed by more data
// (the COSE key sits inside authenticatorData with extensions possibly after it).
export function decodeCborPrefix(bytes: Uint8Array, start: number): [CborValue, number] {
  return decodeAt(bytes, start, 0);
}

function decodeAt(bytes: Uint8Array, offset: number, depth: number): [CborValue, number] {
  if (depth > MAX_DEPTH) throw new Error("CBOR: too deep");
  if (offset >= bytes.length) throw new Error("CBOR: truncated");
  const initial = bytes[offset]!;
  const major = initial >> 5;
  const info = initial & 0x1f;
  let [length, at] = readLength(bytes, offset + 1, info);
  switch (major) {
    case 0:
      return [length, at];
    case 1:
      return [typeof length === "bigint" ? -1n - length : -1 - length, at];
    case 2: {
      const size = toSize(length);
      if (at + size > bytes.length) throw new Error("CBOR: truncated bytes");
      return [bytes.slice(at, at + size), at + size];
    }
    case 3: {
      const size = toSize(length);
      if (at + size > bytes.length) throw new Error("CBOR: truncated text");
      return [
        new TextDecoder("utf-8", { fatal: true }).decode(bytes.slice(at, at + size)),
        at + size,
      ];
    }
    case 4: {
      const items: CborValue[] = [];
      for (let index = 0; index < toSize(length); index++) {
        let item: CborValue;
        [item, at] = decodeAt(bytes, at, depth + 1);
        items.push(item);
      }
      return [items, at];
    }
    case 5: {
      const map = new Map<CborValue, CborValue>();
      for (let index = 0; index < toSize(length); index++) {
        let key: CborValue;
        let value: CborValue;
        [key, at] = decodeAt(bytes, at, depth + 1);
        [value, at] = decodeAt(bytes, at, depth + 1);
        if (typeof key !== "number" && typeof key !== "string")
          throw new Error("CBOR: unsupported map key");
        if (map.has(key)) throw new Error("CBOR: duplicate map key");
        map.set(key, value);
      }
      return [map, at];
    }
    case 7:
      if (info === 20) return [false, offset + 1];
      if (info === 21) return [true, offset + 1];
      if (info === 22) return [null, offset + 1];
      throw new Error("CBOR: unsupported simple value");
    default:
      throw new Error(`CBOR: unsupported major type ${major}`);
  }
}

function readLength(bytes: Uint8Array, offset: number, info: number): [number | bigint, number] {
  if (info < 24) return [info, offset];
  const sizes: Record<number, number> = { 24: 1, 25: 2, 26: 4, 27: 8 };
  const size = sizes[info];
  if (size === undefined) throw new Error("CBOR: indefinite or reserved length");
  if (offset + size > bytes.length) throw new Error("CBOR: truncated length");
  let value = 0n;
  for (let index = 0; index < size; index++) value = (value << 8n) | BigInt(bytes[offset + index]!);
  return [value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value, offset + size];
}

function toSize(length: number | bigint): number {
  if (typeof length === "bigint" || length > 1 << 20) throw new Error("CBOR: length too large");
  return length;
}
