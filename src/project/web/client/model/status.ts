import type { ThreadState, ThreadView } from "../../../types.ts";
import {
  WAIT_LABELS,
  READ_LABELS,
  STATE_LABELS,
  othersHoldDelivery,
} from "../../../thread-state.ts";
import type { ThreadDisplay } from "../../types.ts";

const STATE_ORDER = Object.keys(STATE_LABELS);
export const ATTENTION_STATES: ReadonlySet<string> = new Set(["review_ready", "failed", "paused"]);

export function stateLabel(state: string): string {
  return Object.hasOwn(STATE_LABELS, state) ? STATE_LABELS[state as ThreadState] : state;
}

export type DisplayState = ThreadDisplay["state"];

// What lists, details and banners show. "blocked" stays the thread's own declaration: only an
// open card turns it into a question the person can answer.
export const DISPLAY_LABELS: Record<DisplayState, string> = {
  awaiting_answer: "回答待ち",
  no_question: "連絡待ち",
  ...WAIT_LABELS,
  ...READ_LABELS,
  ...STATE_LABELS,
  resume_pending: "再開待ち",
  delivering: "納品中",
};
const DISPLAY_ORDER: readonly DisplayState[] = [
  "awaiting_answer",
  "no_question",
  "read_setup",
  "read_wait",
  "blocked",
  "review_ready",
  "failed",
  "paused",
  "thread_wait",
  "coordinator_wait",
  "hub_wait",
  "external_wait",
  "unknown_wait",
  "resume_pending",
  "delivering",
  "working",
  "waiting",
  "idle",
  "done",
];

export function displayLabel(state: string): string {
  return Object.hasOwn(DISPLAY_LABELS, state) ? DISPLAY_LABELS[state as DisplayState] : state;
}

export function displayRank(state: string): number {
  const idx = DISPLAY_ORDER.indexOf(state as DisplayState);
  return idx === -1 ? DISPLAY_ORDER.length : idx;
}

export function awaitsPerson(display: Pick<ThreadDisplay, "state" | "action">): boolean {
  return (
    display.state === "awaiting_answer" ||
    display.state === "no_question" ||
    display.state === "read_setup" ||
    ATTENTION_STATES.has(display.state) ||
    // Input is queued, but the autonomy limit still needs a message from the person.
    (display.state === "resume_pending" && display.action === "send_to_resume")
  );
}

// A finished worktree waits on the person only once the coordinator has checked its plan.
export function awaitsPersonOn(
  view: Pick<ThreadView, "delivery" | "unchanged" | "deliveryHold">,
  display: Pick<ThreadDisplay, "state" | "action">,
): boolean {
  if (display.state === "review_ready" && view.unchanged) return !!view.deliveryHold;
  return (
    awaitsPerson(display) &&
    !(display.state === "review_ready" && othersHoldDelivery(view.delivery))
  );
}

export function stateRank(state: string): number {
  const idx = STATE_ORDER.indexOf(state);
  return idx === -1 ? STATE_ORDER.length : idx;
}

export function workerThreads<
  T extends Pick<ThreadView, "role" | "thread" | "state" | "createdSeq">,
>(threads: readonly T[], rank: (thread: T) => number = (t) => stateRank(t.state)): T[] {
  return threads
    .filter((t) => t.role === "thread" && t.thread !== "coord")
    .toSorted((a, b) => rank(a) - rank(b) || (b.createdSeq ?? 0) - (a.createdSeq ?? 0));
}

export const VERDICTS = [
  { id: "adopted", label: "採用", desc: "変更をそのまま取り込んだ" },
  { id: "patched", label: "修正して採用", desc: "手直しを加えて取り込んだ" },
  { id: "redone", label: "やり直し", desc: "方針を見直して別スレッドでやり直す" },
  { id: "discarded", label: "破棄", desc: "成果物は使わずに閉じる" },
] as const;

export function verdictLabel(verdict: string | null | undefined): string {
  if (!verdict) return "記録なし";
  const info = VERDICTS.find((v) => v.id === verdict);
  return info ? `${info.label}（${info.id}）` : verdict;
}
