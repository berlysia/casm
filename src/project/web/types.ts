import type { SshState } from "../types.ts";
import type {
  DeliveryPlan,
  Event,
  QueueMessage,
  InboxJson,
  ThreadView,
  VerifyView,
} from "../types.ts";

// JSON data exchanged by the server and browser.
export type MemoryTopic = {
  topic: string;
  body: string;
  version: string;
  proposals: number[];
  cards: string[];
};

export type ThreadDiff = {
  branch: string;
  files: string;
  uncommitted?: number | undefined;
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
  // Delivery decisions ready for the coordinator pane’s jump button.
  approvalThreads?: string[];
  archived?: { projectId: string; revision: number };
  hub: { running: boolean };
  // What project.json names; the running session (threads[coord]) may still be on the previous one.
  coordinator: CoordinatorSetting;
};
// GET /api/models: per agent, the CLI's model list, the efforts casm accepts, and what the CLI
// runs when casm passes no model or effort (null when neither the CLI nor a setting names it).
// A model's effort is what the CLI runs it with when casm passes none, when the CLI says (codex).
export type ModelsResponse = {
  agents: {
    agent: string;
    models: { id: string; label: string; effort?: string }[];
    efforts: string[];
    default: { model: string | null; effort: string | null };
  }[];
};
export type UndeliveredCounts = {
  total: number;
  human: number;
  proxy: number;
  report: number;
  cardAnswer: number;
  verify: number;
  refused: number;
  other: number;
};

export type DiagnosticBlock = {
  needsHuman: boolean;
  summary: string;
  resolution: string;
} & (
  | { kind: "ssh_locked"; action: "unlock_ssh"; command: string }
  | { kind: "hub_stopped"; action: "start_hub"; command: string }
  | { kind: "project_archived"; action: "unarchive_project" }
  | { kind: "failed"; action: "renew_coord"; command: string; error: string | null }
  | { kind: "failed"; action: "close_or_redo" | "send_to_resume"; error: string | null }
  | { kind: "working"; action: "wait" | "interrupt_coord" }
  | { kind: "compacting"; action: "interrupt_coord" }
  | { kind: "blocked_card"; action: "answer_card"; cardId: string }
  | {
      kind: "waiting_after";
      worktreeBlocked?: boolean;
      action: "open_dependency";
      dependencies: Pick<ThreadView, "thread" | "title" | "state">[];
    }
  | { kind: "paused" | "coord_unstarted"; action: "send_to_resume" }
  | { kind: "wake_retrying"; action: "wait"; error: string | null }
  | {
      kind:
        | "concurrency_full"
        | "verify_running"
        | "verify_waiting"
        | "pending_request"
        | "ready_soon";
      action: "wait";
    }
);

export type DeliveryBlockCode = DiagnosticBlock["kind"];
export type DeliveryActionKind = DiagnosticBlock["action"];

export type PendingRequestItem = {
  seq: number;
  title: string;
  agent: string;
  cardId: string | null;
} & (
  | { reason: "approval_card" | "concurrency_full" | "hub_stopped" | "pending_sweep" }
  | ({ reason: "ssh_locked" } & Extract<DiagnosticBlock, { kind: "ssh_locked" }>)
);
export type HubSlots = Record<
  "work" | "human" | "coordinator",
  { active: number; limit: number | null }
>;
export type ThreadDisplay = {
  passiveWait?: boolean;
  read?: boolean;
  answer?: "pending" | "working" | "stopped";
  state:
    | ThreadView["state"]
    | "read_wait"
    | "read_setup"
    | "awaiting_answer"
    | "resume_pending"
    | "no_question"
    | "thread_wait"
    | "coordinator_wait"
    | "hub_wait"
    | "external_wait"
    | "unknown_wait"
    | "delivering";
  label: string;
  reason: DeliveryBlockCode | "protocol_rejected" | "no_card" | null;
  summary: string | null;
  action: DeliveryActionKind | null;
  cardId: string | null;
  rejection: string | null;
};
export type ThreadDiagnostic = {
  // Shared by lists, detail and banners. Older servers only return block.
  display?: ThreadDisplay;
  thread: string;
  block: DiagnosticBlock | null;
  undelivered: UndeliveredCounts;
  verifyState: VerifyView["state"] | null;
  wakeFailures: number;
  lastWakeError: string | null;
  lastDeliveredAt: string | null;
  deliveredAt: Record<string, string>;
};
export type DiagnosticsResponse = {
  roots?: { state: string; config: string };
  originChange?: {
    cleanup: number;
    undeliveredCloud: number;
    releasePending: boolean;
    pendingApprovals: number;
  };
  hub: {
    ssh: SshState | null;
    running: boolean;
    maxConcurrent: number | null;
    // Per-pool occupancy. activeCount and activeWorkers still include all non-coordinators.
    slots?: HubSlots;
    activeCount: number;
    activeWorkers: {
      slot?: "work" | "human";
      project: string;
      thread: string;
      title: string;
      agent: string;
      casmId: string;
    }[];
  };
  coordinator: ThreadDiagnostic & {
    compacting: boolean;
    autonomousWakes: number;
    autonomyLimit: number;
    pendingRequests: PendingRequestItem[];
  };
  threads: Record<string, ThreadDiagnostic>;
};

export type { QueueAction as QueueActionRequest } from "../types.ts";
export type QueueActionResponse = {
  thread: string;
  seqs: number[];
  operationSeq: number;
  requestSeq: number | null;
  waitDelivery: boolean;
};
export type QueueChangeResponse = {
  seq: number;
  operationSeq: number;
  message: QueueMessage;
  draft: { thread: string; text: string; replyTo: number | null; attachments?: string[] } | null;
};
// GET posts/<seq>: the conversations that hold an event. `detail`: only their detail log shows it.
export type PostPlace = { seq: number; kind: string; threads: string[]; detail: boolean };
export type HistoryPage = {
  cursor?: number;
  queueUpdates?: QueueMessage[];
  events: Event[];
  olderBefore?: number | null;
  replySources?: Record<number, { thread: string; label: string }>;
  // Words a finished turn left outside its @casm lines, by the seq of its turn.finished.
  asides?: Record<number, string>;
};

export type ThreadResponse = HistoryPage & {
  view: ThreadView;
  closedVerdict?: string;
  diff: ThreadDiff;
  verify: VerifyView | null;
  // Why the next check has not started yet, such as another host check running.
  verifyWaiting?: string | null;
  verifyCommand: string | null;
  images: string[];
};

export type CredentialDescriptor = { type: "public-key"; id: string };
export type ChallengeResponse = {
  syncedHeads?: string[];
  // The coordinator checks the branch again: why, in the words of the decision list.
  recheck?: string;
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
