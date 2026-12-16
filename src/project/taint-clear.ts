// casm project: the person lifts a thread's "read outside" marks (taint.cleared). Only the person
// at a terminal or with a passkey can; the coordinator, threads and outside agents have no path.
// The marked records stay in the ledger; derive.ts counts only the records after the clearance,
// so a later read outside, or tainted input, marks the thread again.
import { failure } from "../state.ts";
import { deriveThread } from "./derive.ts";
import type { Proof } from "./human.ts";
import { textProblem } from "./protocol.ts";
import { appendEvents, checkThread, COORD, readConfig, type Event, type NewEvent } from "./store.ts";

export function taintClearReason(reason: unknown): string {
  if (
    typeof reason !== "string" ||
    !reason.trim() ||
    reason.length > 500 ||
    textProblem(reason, false)
  )
    throw failure(2, "印を取り消す理由は 1〜500 字の 1 行で指定してください");
  return reason;
}

// What the person lifts, for the record and the passkey challenge. Throws when there is nothing.
export function taintToClear(events: Event[], thread: string) {
  // The coordinator carries no mark of its own; its marks belong to each input and output.
  if (thread === COORD) throw failure(2, "調整役の印は取り消せません");
  checkThread(thread, false);
  const created = events.find((e) => e.thread === thread && e.kind === "thread.created");
  if (!created || events.some((e) => e.thread === thread && e.kind === "thread.closed"))
    throw failure(2, "Expected an open thread");
  const view = deriveThread(events, thread, () => null);
  const marked = view.tainted || view.directTainted === true || view.inheritedTainted === true;
  if (view.taintMark === null || view.taintMark === undefined || !marked)
    throw failure(4, "取り消す外部参照の印がありません");
  return {
    through: view.taintMark,
    direct: (view.directTaints ?? []).length,
    inherited: view.inheritedTainted === true,
  };
}

export function recordTaintClear(
  dir: string,
  project: string,
  thread: string,
  reason: unknown,
  proof: Proof,
  // The passkey challenge's bound values: the clearance covers the mark the person saw.
  signed?: { through: number; projectId: string },
) {
  // A tailnet session alone could be a worker on the same host reaching the page through
  // Tailscale Serve, so only the terminal or a passkey counts, as for lifting a delivery hold.
  if (proof.assurance !== "tty" && !(proof.assurance === "passkey" && signed))
    throw failure(2, "印の取り消しには本人の端末または passkey が必要です");
  const text = taintClearReason(reason);
  return appendEvents(dir, project, (events): NewEvent[] => {
    if (signed && readConfig(dir, project).projectId !== signed.projectId)
      throw failure(4, "外部参照の印が変わりました");
    const found = taintToClear(events, thread);
    if (signed && found.through !== signed.through)
      throw failure(4, "外部参照の印が変わりました。画面を読み直してから取り消してください");
    return [
      {
        ...proof,
        origin: "human",
        kind: "taint.cleared",
        thread,
        reason: text,
        through: found.through,
        cleared: { direct: found.direct, inherited: found.inherited },
      },
    ];
  })[0]!;
}
