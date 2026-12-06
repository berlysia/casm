import type { ThreadState, ThreadView } from "../../../derive.ts";
import { STATE_LABELS } from "../../../thread-state.ts";

const STATE_ORDER = Object.keys(STATE_LABELS);
export const ATTENTION_STATES: ReadonlySet<string> = new Set([
  "blocked",
  "review_ready",
  "failed",
  "paused",
]);

export function stateLabel(state: string): string {
  return Object.hasOwn(STATE_LABELS, state) ? STATE_LABELS[state as ThreadState] : state;
}

export function stateRank(state: string): number {
  const idx = STATE_ORDER.indexOf(state);
  return idx === -1 ? STATE_ORDER.length : idx;
}

export function workerThreads<
  T extends Pick<ThreadView, "role" | "thread" | "state" | "createdSeq">,
>(threads: readonly T[]): T[] {
  return threads
    .filter((t) => t.role === "thread" && t.thread !== "coord")
    .toSorted(
      (a, b) =>
        stateRank(a.state) - stateRank(b.state) || (b.createdSeq ?? 0) - (a.createdSeq ?? 0),
    );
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
