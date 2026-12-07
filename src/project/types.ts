// Project data shared by the CLI, server, and browser.

export type Origin = "human" | "agent" | "hub";
export type Event = {
  v: number;
  seq: number;
  at: string;
  kind: string;
  origin: Origin;
  thread?: string;
  [key: string]: unknown;
};

export type ThreadState =
  | "working"
  | "waiting"
  | "idle"
  | "blocked"
  | "review_ready"
  | "paused"
  | "failed"
  | "done";
export type Option = { label: string; consequence: string };
export type Card = {
  card: string;
  seq: number;
  thread: string;
  question: string;
  options: Option[];
  // null: the hub asks without a recommendation (it does not judge the content it gates).
  recommended: number | null;
  cardSha256: string;
  origin: string;
  about: number | null;
  tainted: boolean;
  answered: { option: number; label: string; seq: number; at: string } | null;
  // seq of the thread's later state line that moved on without the answer (the card is stale).
  withdrawn: number | null;
};

export type ThreadView = {
  thread: string;
  role: "thread" | "coordinator";
  title: string;
  agent: string;
  // What the current session was started with; null means the CLI's own default (see models.ts).
  model: string | null;
  effort: string | null;
  casmId: string | null;
  branch: string | null;
  targetRef: string | null;
  handle: string | null;
  createdAt: string | null;
  createdSeq: number | null;
  requestSeq: number | null;
  state: ThreadState;
  reason: string | null;
  lastPost: string | null;
  progress: { text: string; status: string }[] | null;
  cards: Card[];
  undelivered: Event[];
  rejected: number;
  tainted: boolean;
  turns: number;
  lastHumanSeq: number;
  autonomousWakes: number;
  after: string[];
};

export type VerifyView = {
  state: "running" | "passed" | "failed" | "skipped";
  commit: string | null;
  command: string;
  exitCode: number | null;
  reason: string | null;
  tail: string | null;
  at: string;
  seq: number;
};

export type InboxJson = {
  replies: Pick<Event, "seq" | "at" | "text" | "tainted">[];
  threads: ThreadView[];
};
