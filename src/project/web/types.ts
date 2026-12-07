import type { DeliveryPlan, Event, InboxJson, ThreadView, VerifyView } from "../types.ts";

// JSON data exchanged by the server and browser.
export type ThreadDiff = {
  branch: string;
  files: string;
  patch: string;
  truncated: boolean;
} | null;

export type Assertion = {
  id: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
};
export type Registration = { id: string; clientDataJSON: string; attestationObject: string };

export type CoordinatorSetting = { agent: string; model: string | null; effort: string | null };
export type InboxResponse = InboxJson & {
  archived?: { projectId: string; revision: number };
  hub: { running: boolean };
  // What project.json names; the running session (threads[coord]) may still be on the previous one.
  coordinator: CoordinatorSetting;
};
// GET /api/models: per agent, the CLI's model list, the efforts casm accepts, and what the CLI
// runs when casm passes no model or effort (null when no setting names it).
export type ModelsResponse = {
  agents: {
    agent: string;
    models: { id: string; label: string }[];
    efforts: string[];
    default: { model: string | null; effort: string | null };
  }[];
};
export type ThreadResponse = {
  view: ThreadView;
  events: Event[];
  diff: ThreadDiff;
  verify: VerifyView | null;
  verifyCommand: string | null;
  images: string[];
};

export type CredentialDescriptor = { type: "public-key"; id: string };
export type ChallengeResponse = {
  plan?: DeliveryPlan;
  challenge: string;
  rpId: string;
  allowCredentials: CredentialDescriptor[];
};
export type EnrollOptionsResponse = {
  challenge: string;
  rp: { id: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: { type: "public-key"; alg: number }[];
  authenticatorSelection: { residentKey: "preferred"; userVerification: "required" };
  attestation: "none";
  excludeCredentials: CredentialDescriptor[];
};
export type AssertionCredential = { id: string; response: Omit<Assertion, "id"> };
export type RegistrationCredential = { id: string; response: Omit<Registration, "id"> };

export type LiveStep = {
  id: string;
  kind: "tool" | "thinking" | "status";
  label: string;
  detail: string | null;
  state: "running" | "done";
};
export type LiveOutput = { steps: LiveStep[]; text: string; truncated: boolean };
export type LiveSnapshot = LiveOutput & {
  running: boolean;
  agent: string | null;
  startedAt: string | null;
  lastOutputAt: string | null;
};
