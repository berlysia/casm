// Project data shared by the CLI, server, and browser.
import type { DirectTaint, TaintCleared } from "./taint-basis.ts";

export type Origin = "human" | "agent" | "hub";
export type Attachment = { id: string; name: string; bytes: number; mime: string; sha256: string };
export const MAX_ATTACHMENTS = 4;
export type Event = {
  v: number;
  seq: number;
  at: string;
  kind: string;
  origin: Origin;
  thread?: string;
  attachments?: Attachment[];
  [key: string]: unknown;
};

export type QueueAction = {
  action: "withdraw" | "reroute";
  seqs: number[];
  waitDelivery?: boolean;
};
export type QueueMessageState = {
  deliveryState: "queued" | "delivering" | "delivered" | "redelivering" | "withdrawn" | "refused";
  interrupt: boolean;
  canWithdraw: boolean;
  canReroute?: boolean;
  withdrawRequiresPasskey?: boolean;
  rerouteRequestSeq?: number;
  canPromote: boolean;
};
export type QueueMessage = Event & QueueMessageState;

export const FAILED_CLOSE_LABEL = "失敗後に終了";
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
  spawnRequests?: number[];
  tainted: boolean;
  // The step the card is about cannot be undone (an outward send, a delete...): the thread waits
  // for the answer and the window asks for a passkey. Cards from before this flag count as
  // irreversible.
  irreversible: boolean;
  // The thread went on with the recommended option without waiting; an answer that picks
  // another option reaches it later and overturns the choice.
  proceeding: boolean;
  // option and label are null when the person answered in their own words only. text is the
  // person's own words, given alone or alongside an option.
  answered: {
    option: number | null;
    label: string | null;
    text?: string;
    seq: number;
    at: string;
  } | null;
  // seq of the thread's later state line that moved on without the answer (the card is stale).
  withdrawn: number | null;
};

export type DeliveryAutomation =
  | { state: "waiting" | "running" | "manual" | "approved" }
  | { state: "excluded"; reason: string };

export type CoordinatorReview = { originalHead?: string; head: string; at: string; checks: string };
export type DeliveryStatus = {
  resolutionPending?: boolean;
  syncedHeads?: string[];
  head?: string;
  review?: CoordinatorReview;
  automation?: DeliveryAutomation;
  // What a delivery the hub takes in without the person waits for (auto-delivery.ts).
  // Set only where no approval or stop for it is in the decision list.
  auto?: string;
  stage: string;
  label: string;
  next: string;
  owner: string;
  reason: string | null;
  // Why an approval the person could give before cannot be given now. Set only while the
  // coordinator checks again a branch it had reviewed at an earlier head.
  recheck?: string;
};
export type HumanWork = { start: number; seq: number; task: string; steps: string; result: string };
export type ResultReport = { finding: string; evidence: string; unchecked: string; next: string };
export type ThreadView = {
  humanWork?: HumanWork;
  unchanged?: {
    report?: ResultReport;
    first?: string;
    automatic: boolean;
    dirty?: boolean;
    uncommitted?: boolean;
    blocker?: string;
  };
  waitFor?: string;
  waitTarget?: {
    thread: string;
    title: string;
    state: ThreadState;
    handedTo?: string;
    closedFailed?: boolean;
    cycle: boolean;
    awaitingAnswer?: boolean;
  };
  readNotice?: {
    state: "read_wait" | "read_setup" | "resume_pending" | "working";
    summary: string;
  };
  receivedAnswer?: boolean;
  turnRejection?: string;
  delivery?: DeliveryStatus | undefined;
  cloneOutstanding?: string | undefined;
  thread: string;
  role: "thread" | "coordinator";
  title: string;
  agent: string;
  // What the current session was started with; null means the CLI's own default (see models.ts).
  model: string | null;
  effort: string | null;
  // The model the CLI reported running on its last turn (claude's init line, codex's rollout);
  // absent before a turn ends or when the CLI does not say (agy).
  ranModel?: string | null;
  casmId: string | null;
  branch: string | null;
  targetRef: string | null;
  handle: string | null;
  createdAt: string | null;
  createdSeq: number | null;
  requestSeq: number | null;
  state: ThreadState;
  handedTo?: string;
  closedFailed?: boolean;
  reason: string | null;
  lastPost: string | null;
  progress: { text: string; status: string }[] | null;
  cards: Card[];
  // Only actionable input can wake a worker or hold a delivery.
  undelivered: Event[];
  notices?: Event[];
  rejected: number;
  tainted: boolean;
  deliveryHold?: { seq: number; at: string; origin: Origin; from?: string; reason: string | null } | null;
  directTainted?: boolean;
  // Each own turn that read outside and what it called (src/project/taint-basis.ts).
  directTaints?: DirectTaint[];
  inheritedTainted?: boolean;
  // The person's latest lifting of the marks; only later records mark the thread.
  taintCleared?: TaintCleared;
  // The newest record carrying a mark, which a clearance is bound to (null: no mark).
  taintMark?: number | null;
  turns: number;
  lastHumanSeq: number;
  autonomousWakes: number;
  after: string[];
  waitDelivery?: boolean;
  adopted?: boolean;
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
  message?: { subject: string; body: string; description: string };
  hostVerify?: string[];
  hostScreenshot?: boolean;
  id: string;
  repo: string;
  remote: string | null;
  remoteId: string | null;
  branch: string;
  head: string;
  defaultBranch: string;
  target: string;
  method: "merge commit";
  route?: "direct";
  worktree: string | null;
  localBranch: string | null;
  remoteBranch: string;
  previousRemoteHead: string | null;
  cloudSource: { branch: string; head: string } | null;
  intermediate: boolean;
};

/**
 * One line of a delivery plan. `label` is the full Japanese label the CLI prints;
 * `short` is the label under its group heading in the window. `hash` follows the
 * value after " @ " and `note` goes in full-width parentheses.
 */
export type PlanRow = {
  label: string;
  short?: string;
  value: string;
  kind: "id" | "path" | "ref" | "text";
  hash?: string;
  note?: string;
};
export type PlanGroup = { title: string; rows: PlanRow[] };

export const READ_ONLY_CONFLICT =
  "担当が読み取り専用のため、デフォルトブランチとの衝突を自動で展開しませんでした。" +
  "調整役は作業ブランチの差分を確認し、書き込める担当に衝突の解消を依頼してください。";

// Why a UI change cannot be adopted yet. Delivery gates already in the event log keep the
// earlier wording, so readers that match the reason accept both.
export const MISSING_UI_IMAGE = "このスレッドに画面の画像が保存されていません";
export const MISSING_UI_IMAGE_REASONS: readonly string[] = [
  MISSING_UI_IMAGE,
  "UI 変更のラスタ画像がスレッドの棚にありません",
];

export function planGroups(plan: DeliveryPlan): PlanGroup[] {
  const subject: PlanRow[] = [
    { label: "計画 ID", value: plan.id, kind: "id" },
    { label: "リポジトリ", value: plan.repo, kind: "path" },
    { label: "origin", value: plan.remote ?? "未設定", kind: "text" },
    { label: "採用する head", value: plan.branch, kind: "ref", hash: plan.head },
  ];
  if (plan.message) {
    const pr = !plan.intermediate && plan.route !== "direct";
    subject.push(
      { label: pr ? "PR とマージの題" : "マージの題", value: plan.message.subject, kind: "text" },
      { label: "マージ本文", value: plan.message.body, kind: "text" },
    );
    if (pr) subject.push({ label: "PR 概要", value: plan.message.description, kind: "text" });
  }
  if (plan.hostVerify)
    subject.push({
      label: "ホスト検査",
      value:
        JSON.stringify(plan.hostVerify) + (plan.hostScreenshot ? "（撮影した PNG を保存し、ファイル一覧に表示）" : ""),
      kind: "text",
      note: "外部資料を参照したため、承認後に作業ブランチと必要な統合結果をホストで検査します。失敗時は納品しません",
    });
  const delivery: PlanRow[] = [
    { label: "納品先", value: plan.defaultBranch, kind: "ref" },
    ...(plan.intermediate
      ? [{ label: "中間統合先", value: plan.target, kind: "ref", note: "未納品のまま" } as const]
      : plan.route === "direct"
        ? [
            {
              label: "直接 push",
              value: "origin/" + plan.target,
              kind: "ref",
              note: "PR なし、merge commit、到達済みなら省略",
            } as const,
          ]
        : [
            { label: "push", value: "origin/" + plan.branch, kind: "ref" } as const,
            {
              label: "PR",
              value: plan.branch + " → " + plan.target,
              kind: "ref",
              note: plan.method + "、既に到達済みなら省略",
            } as const,
          ]),
  ];
  const cleanup: PlanRow[] = plan.intermediate
    ? []
    : [
        { label: "削除するリモートブランチ", short: "リモートブランチ", value: plan.remoteBranch, kind: "ref" },
        ...(plan.cloudSource
          ? [
              {
                label: "削除するクラウドブランチ",
                short: "クラウドブランチ",
                value: plan.cloudSource.branch,
                kind: "ref",
                hash: plan.cloudSource.head,
              } as const,
            ]
          : []),
        ...(plan.localBranch
          ? [
              {
                label: "削除するローカルブランチ",
                short: "ローカルブランチ",
                value: plan.localBranch,
                kind: "ref",
              } as const,
            ]
          : []),
        ...(plan.worktree
          ? [
              {
                label: "削除する worktree",
                short: "worktree",
                value: plan.worktree,
                kind: "path",
              } as const,
            ]
          : []),
      ];
  return [
    { title: "採用するもの", rows: subject },
    { title: "納品", rows: delivery },
    ...(cleanup.length ? [{ title: "納品後に削除", rows: cleanup }] : []),
  ];
}

export function describePlan(plan: DeliveryPlan): string {
  return formatPlanGroups(planGroups(plan));
}

export function formatPlanGroups(groups: PlanGroup[]): string {
  return groups
    .flatMap((group) => group.rows)
    .map(
      (row) =>
        row.label +
        "  " +
        row.value +
        (row.hash ? " @ " + row.hash : "") +
        (row.note ? "（" + row.note + "）" : ""),
    )
    .join("\n");
}

export type SshState = {
  locked: boolean;
  watcher: "keys" | "ssh-add" | "backoff";
  command: string;
  since: string;
  error: string | null;
};

type DecisionBase = { id: string; thread: string | null; title: string; reason: string };
export type Resolution = {
  reason: "same" | "behavior" | "appearance" | "authority" | "external" | "unknown";
  title: string;
  before: string;
  after: string;
  unchanged: string;
  opinion: string;
  focus: string;
  diff: string;
  from: string;
  head: string;
  beforeImage?: string;
  afterImage?: string;
  // The reviewer's own words, shown as data: authority and external changes in separate boxes.
  gained?: string;
  lost?: string;
  sources?: string;
  used?: string;
  // The reviewer's focus stands in for the pair required by this reason.
  reviewerFocus?: boolean;
};

// Host-check pictures of one screen at the approved head and at the resolved one. A side without
// a saved picture is left out. The check's whole sheet has no scene name.
export type ResolutionShots = {
  scene?: string;
  before?: { path: string; at: string };
  after?: { path: string; at: string };
  // The two files are byte-identical.
  same?: boolean;
};

export type Decision =
  | (DecisionBase & { kind: "discard"; stage: "proposal"; proposal: number;
      head: string; branch: string; remote: boolean })
  | (DecisionBase & { kind: "ask"; card: Card })
  | (DecisionBase & {
      kind: "delivery";
      stage: string;
      review?: CoordinatorReview;
      // The thread's shelf images, newest first, so the card shows the latest check on top.
      images?: string[];
      resolution?: Resolution;
      // With resolution: the pictures to compare, the sheet first.
      shots?: ResolutionShots[];
      // Present while the coordinator checks the branch again: the item stays, not approvable.
      recheck?: string;
    })
  | (DecisionBase & { kind: "stop"; stage: string; humanWork?: HumanWork });
// An approval held back until the checks before it are done (decision-ready.ts).
export type Preparing = {
  thread: string;
  title: string;
  reason: string;
  since: string | null;
  stalled: boolean;
};
export type DecisionsResponse = {
  items: Decision[];
  // total leaves out the items waiting for the coordinator's recheck, counted in rechecking,
  // and the approvals still being prepared, counted in preparing.
  counts: {
    ask: number;
    discard?: number;
    delivery: number;
    stop: number;
    total: number;
    rechecking?: number;
    preparing?: number;
  };
  preparing?: Preparing[];
  cursor: number;
};
