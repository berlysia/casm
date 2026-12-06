import type {
  AssertionCredential,
  ChallengeResponse,
  EnrollOptionsResponse,
  RegistrationCredential,
} from "../../server.ts";

export function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

export function toBase64url(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeDescriptor({ type, id }: ChallengeResponse["allowCredentials"][number]) {
  return { type, id: fromBase64url(id) };
}

export function assertionOptions(options: ChallengeResponse) {
  return {
    challenge: fromBase64url(options.challenge),
    rpId: options.rpId,
    allowCredentials: options.allowCredentials.map(decodeDescriptor),
    userVerification: "required" as const,
    timeout: 60000,
  };
}

export function registrationOptions(options: EnrollOptionsResponse) {
  return {
    ...options,
    challenge: fromBase64url(options.challenge),
    user: { ...options.user, id: fromBase64url(options.user.id) },
    excludeCredentials: options.excludeCredentials.map(decodeDescriptor),
  };
}

type BinaryCredential<Field extends string> = {
  id: string;
  response: Record<Field, ArrayBuffer>;
};

export function assertionCredential(
  credential: BinaryCredential<keyof AssertionCredential["response"]>,
): AssertionCredential {
  const { id, response } = credential;
  return {
    id,
    response: {
      clientDataJSON: toBase64url(response.clientDataJSON),
      authenticatorData: toBase64url(response.authenticatorData),
      signature: toBase64url(response.signature),
    },
  };
}

export function registrationCredential(
  credential: BinaryCredential<keyof RegistrationCredential["response"]>,
): RegistrationCredential {
  const { id, response } = credential;
  return {
    id,
    response: {
      clientDataJSON: toBase64url(response.clientDataJSON),
      attestationObject: toBase64url(response.attestationObject),
    },
  };
}
