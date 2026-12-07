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

export type DeliveryStatus = {
  stage: string;
  label: string;
  next: string;
  owner: string;
  reason: string | null;
};
export type ThreadView = {
  delivery?: DeliveryStatus | undefined;
  cloneOutstanding?: string | undefined;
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

export type DeliveryPlan = {
  id: string;
  repo: string;
  remote: string | null;
  remoteId: string | null;
  branch: string;
  head: string;
  defaultBranch: string;
  target: string;
  method: "merge commit";
  worktree: string | null;
  localBranch: string | null;
  remoteBranch: string;
  previousRemoteHead: string | null;
  cloudSource: { branch: string; head: string } | null;
  intermediate: boolean;
};

export function describePlan(plan: DeliveryPlan): string {
  return [
    "計画 ID  " + plan.id,
    "リポジトリ  " + plan.repo,
    "origin  " + (plan.remote ?? "未設定"),
    "採用する head  " + plan.branch + " @ " + plan.head,
    "納品先  " + plan.defaultBranch,
    ...(plan.intermediate
      ? ["中間統合先  " + plan.target + "（未納品のまま）"]
      : [
          "push  origin/" + plan.branch,
          "PR  " +
            plan.branch +
            " → " +
            plan.target +
            "（" +
            plan.method +
            "、既に到達済みなら省略）",
          "削除するリモート枝  " + plan.remoteBranch,
          ...(plan.cloudSource
            ? ["削除する cloud 枝  " + plan.cloudSource.branch + " @ " + plan.cloudSource.head]
            : []),
          ...(plan.localBranch ? ["削除するローカル枝  " + plan.localBranch] : []),
          ...(plan.worktree ? ["削除する worktree  " + plan.worktree] : []),
        ]),
  ].join("\n");
}
