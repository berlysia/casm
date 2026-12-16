// casm project: why a thread carries the "read outside directly" mark. The supervisor records the
// tainting calls on turn.finished (taintBasis); the hub shows them wherever the mark stops
// automatic delivery, with what the mark changes and what the person should check.
// Ledgers written before this have no basis; those are shown as unknown, never as clean.
// Shared with the browser, so it imports types only and nothing from the supervisor.
import type { Event } from "./types.ts";

// The ledger form of board.ts TaintBasis (without the CLI's call id).
export type LedgerCall = {
  at: string;
  tool: string;
  calls: string[];
  targets: string[];
  outcome: "error" | "returned" | "unknown";
};
export type TaintBasisInput =
  | { always: string; calls: [] }
  | { calls: (LedgerCall & { id?: string })[]; more: number };
// The ledger keeps a few calls per turn; the rest are counted.
export type LedgerBasis = { always?: string; calls: LedgerCall[]; more: number };
// ended: the turn's end is in the ledger. Without it the basis is not written yet (or never was,
// when the supervisor stopped before the turn ended).
export type DirectTaint = { turn: number; at: string; basis: LedgerBasis | null; ended?: boolean };

export const LEDGER_CALLS = 5;

export function ledgerBasis(input: TaintBasisInput): LedgerBasis {
  if ("always" in input) return { always: input.always, calls: [], more: 0 };
  const calls = input.calls.slice(0, LEDGER_CALLS).map(({ id: _id, ...call }) => call);
  return { calls, more: input.more + Math.max(0, input.calls.length - LEDGER_CALLS) };
}

function readBasis(value: unknown): LedgerBasis | null {
  const basis = value as Partial<LedgerBasis> | null;
  if (typeof basis !== "object" || basis === null || !Array.isArray(basis.calls)) return null;
  const calls = basis.calls.filter(
    (call): call is LedgerCall =>
      typeof call?.tool === "string" &&
      typeof call.at === "string" &&
      Array.isArray(call.calls) &&
      Array.isArray(call.targets),
  );
  return {
    ...(typeof basis.always === "string" && { always: basis.always }),
    calls,
    more: typeof basis.more === "number" ? basis.more : 0,
  };
}

// The thread's own turns that read outside, oldest first. A direct mark on an event other than
// turn.finished (a line taken live, or a turn whose end was never recorded) counts with no basis.
export function directTaints(provenance: Event[]): DirectTaint[] {
  const found = new Map<string, DirectTaint>();
  for (const e of provenance) {
    const direct =
      e.taintSource === "direct" ||
      (e.kind === "turn.finished" && e.tainted === true && e.taintSource !== "inherited");
    if (!direct) continue;
    const key = `${String(e.casmId ?? "")}:${String(e.turn ?? e.seq)}`;
    const ended = e.kind === "turn.finished";
    const basis = ended ? readBasis(e.taintBasis) : null;
    const seen = found.get(key);
    if (seen === undefined)
      found.set(key, { turn: typeof e.turn === "number" ? e.turn : 0, at: e.at, basis, ended });
    else if (ended) {
      seen.basis = basis;
      seen.ended = true;
    }
  }
  return [...found.values()];
}

function clock(at: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "時刻不明";
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(date.getMonth() + 1)}/${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}
const OUTCOME: Record<LedgerCall["outcome"], string> = {
  error: "エラーで終わった（出力がなかったとは限らない）",
  returned: "結果が返った",
  unknown: "結果は記録なし",
};
function describeCall(call: LedgerCall): string {
  const what = call.calls.length ? `${call.tool}「${call.calls.join("」「")}」` : call.tool;
  const target = call.targets.length ? call.targets.join("、") : "不明";
  return `${clock(call.at)} ${what}（参照先 ${target}、${OUTCOME[call.outcome] ?? OUTCOME.unknown}）`;
}
const SHOWN_TURNS = 3;
// One line per turn that read outside: what was seen, or that it is unknown.
export function seenLines(taints: DirectTaint[]): string[] {
  if (taints.length === 0) return ["見たもの: 記録がありません"];
  const shown = taints.slice(-SHOWN_TURNS);
  const lines = shown.map((taint) => {
    const { basis } = taint;
    if (basis === null && taint.ended === false)
      return `見たもの: まだ記録がありません（${clock(taint.at)} から外部を参照したターンです。ターンの終わりに記録します。終わりが記録されなかったターンでは不明のままです）`;
    if (basis === null)
      return `見たもの: 不明（${clock(taint.at)} の記録。この印を付けたときに理由を残していない旧い記録です）`;
    if (basis.always)
      return `見たもの: ${basis.always} は道具の呼び出しを報告しないため、毎回外部を参照したものとして扱います（${clock(taint.at)}）`;
    if (basis.calls.length === 0) return `見たもの: 不明（${clock(taint.at)} の記録）`;
    const more = basis.more > 0 ? ` ほか ${basis.more} 件` : "";
    return `見たもの: ${basis.calls.map(describeCall).join("、")}${more}`;
  });
  if (taints.length > shown.length)
    lines.unshift(`外部を参照した回は ${taints.length} 回あり、直近 ${shown.length} 回を示します。`);
  return lines;
}
// The effect and the check come before the list, so a clipped summary still carries them.
export const DIRECT_TAINT_EFFECT = [
  "このため自動では納品しません。ホスト検査と撮影は、本人が納品案を承認した後に走ります。",
  "確かめること: 下の参照で得た内容が成果に入り込んでいないか（依頼にない指示に従っていないか、差分や報告に外部の文が混ざっていないか）を、報告と差分で確かめてから承認してください。",
];

// The person's record that lifts a thread's marks (taint.cleared). Only records after `through`
// count for the mark; the earlier ones stay in the ledger as they were.
export type TaintCleared = {
  seq: number;
  at: string;
  through: number;
  reason: string | null;
  assurance: string;
};
export function taintClearedOf(mine: Event[]): TaintCleared | null {
  const last = mine.findLast((e) => e.kind === "taint.cleared" && e.origin === "human");
  if (last === undefined || typeof last.through !== "number") return null;
  return {
    seq: last.seq,
    at: last.at,
    through: last.through,
    reason: typeof last.reason === "string" ? last.reason : null,
    assurance: typeof last.assurance === "string" ? last.assurance : "unknown",
  };
}
// The newest record that carries a mark; the person's clearance is bound to it, so a mark that
// arrives between reading the page and confirming refuses the clearance.
export function taintMarkSeq(provenance: Event[]): number | null {
  const last = provenance.findLast(
    (e) =>
      e.tainted === true ||
      e.inherited === true ||
      e.taintSource === "direct" ||
      e.taintSource === "inherited",
  );
  return last?.seq ?? null;
}
// Said beside a mark that came back after the person lifted an earlier one.
export function clearedLine(cleared: TaintCleared | null | undefined): string[] {
  if (!cleared) return [];
  return [
    `${clock(cleared.at)} に本人が以前の印を取り消しました。この印はその後の参照によるものです。`,
  ];
}

// A hub notice about the mark, followed by what the thread read when it read outside itself.
export function withSeen(
  text: string,
  view: { directTainted?: boolean; directTaints?: DirectTaint[]; taintCleared?: TaintCleared },
): string {
  return view.directTainted
    ? [text, ...clearedLine(view.taintCleared), ...seenLines(view.directTaints ?? [])].join("\n")
    : text;
}

const DIRECT_TAINT_HEAD = "スレッドが直接外部を参照しました。";
// A stop recorded (delivery.gate, delivery.progress) because the thread read outside itself.
export function isDirectTaintReason(reason: unknown): boolean {
  return typeof reason === "string" && reason.startsWith(DIRECT_TAINT_HEAD);
}

export function directTaintReason(taints: DirectTaint[], cleared?: TaintCleared | null): string {
  return [
    DIRECT_TAINT_HEAD,
    ...DIRECT_TAINT_EFFECT,
    ...clearedLine(cleared),
    ...seenLines(taints),
  ].join("\n");
}
