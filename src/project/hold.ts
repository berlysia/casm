import { pendingDiscard } from "./discard-state.ts";
import { failure } from "../state.ts";
import { approvedDelivery } from "./delivery-state.ts";
import type { Proof } from "./human.ts";
import { textProblem } from "./protocol.ts";
import { requireHoldSupport } from "./runtime.ts";
import { appendEvents, checkThread, COORD, readConfig, type Event, type NewEvent } from "./store.ts";

export function holdReason(reason: unknown) {
  if (reason === undefined) return;
  if (
    typeof reason !== "string" ||
    !reason.trim() ||
    reason.length > 500 ||
    textProblem(reason, false)
  )
    throw failure(2, "納品前確認の理由は 1〜500 字の 1 行で指定してください");
  return reason;
}

// Called under the project lock, also used by coordinator ingestion.
export function holdEvents(
  events: Event[],
  thread: string,
  reason: unknown,
  actor:
    | { origin: "agent"; from: string; casmId: string; turn: number }
    | { origin: "human"; proof: Proof },
): NewEvent[] {
  const created = checkOpen(events, thread);
  if (actor.origin === "agent" && actor.from !== COORD) {
    if (actor.from !== thread) throw failure(2, "自分の案件だけ申請できます");
    if (reason === undefined) throw failure(2, "申請には理由が必要です");
    if (created.mode !== "worktree") throw failure(2, "worktree のスレッドだけ申請できます");
    const last = events.findLast((e) => e.thread === thread && e.kind === "delivery.hold");
    // A protocol rejection would itself block automatic delivery even after release.
    if (last || created.holdReleased === true)
      return [
        {
          ...actor,
          kind: "delivery.hold.refused",
          thread,
          reason: last?.hold
            ? "納品前確認はすでに指定されています"
            : "本人が納品前確認を解除したため再申請できません",
        },
      ];
  }
  const approval = approvedDelivery(events, thread);
  if (
    approval &&
    events.some(
      (e) =>
        e.thread === thread &&
        e.seq > approval.seq &&
        (e.kind === "delivery.publishing" ||
          (e.kind === "delivery.progress" &&
            ["merging", "merged", "cleanup"].includes(String(e.stage)))),
    )
  )
    throw failure(4, "取り込みを開始したため納品前確認を指定できません");
  const out: NewEvent[] = [
    {
      ...(actor.origin === "agent" ? actor : { ...actor.proof, origin: actor.origin }),
      kind: "delivery.hold",
      thread,
      hold: true,
      reason: holdReason(reason),
    },
  ];
  if (approval?.auto)
    out.push({
      kind: "delivery.progress",
      origin: "hub",
      thread,
      stage: "review",
      invalidated: true,
      held: true,
    });
  return out;
}

// A thread that takes over another's work starts with the source's latest hold, read when the
// thread is created and recorded under the name of whoever set it. Called under the project lock.
export function inheritHold(
  events: Event[],
  thread: string,
  source: string | undefined,
): NewEvent | undefined {
  if (source === undefined) return;
  const last = events.findLast((e) => e.thread === source && e.kind === "delivery.hold");
  if (last?.hold !== true) return;
  return {
    ...(last.origin === "human"
      ? { origin: "human", assurance: last.assurance }
      : { origin: "agent", from: typeof last.from === "string" ? last.from : COORD }),
    kind: "delivery.hold",
    thread,
    hold: true,
    reason: typeof last.reason === "string" ? last.reason : undefined,
    inheritedFrom: { thread: source, seq: last.seq },
  };
}

// Carry the person's release through repeated moves without inventing a new release event.
export function holdReleased(events: Event[], source: string) {
  const last = events.findLast(
    (e) => e.thread === source && (e.kind === "delivery.hold" || e.kind === "thread.created"),
  );
  return last?.kind === "delivery.hold" ? last.hold === false : last?.holdReleased === true;
}

function checkOpen(events: Event[], thread: string) {
  checkThread(thread, false);
  const created = events.find((e) => e.thread === thread && e.kind === "thread.created");
  if (!created || events.some((e) => e.thread === thread && e.kind === "thread.closed"))
    throw failure(2, "Expected an open thread");
  return created;
}

export function recordHold(
  dir: string,
  project: string,
  thread: string,
  hold: boolean,
  reason: unknown,
  proof: Proof,
  // The passkey challenge's bound values; a release is bound to the hold it lifts.
  signed?: { seq?: number; projectId: string },
) {
  // Both directions need the person: a hold set over the tailnet alone could come from a worker
  // on the same host that reached the page through Tailscale Serve.
  if (proof.assurance !== "tty" && !(proof.assurance === "passkey" && signed))
    throw failure(2, (hold ? "指定" : "解除") + "には本人の端末または passkey が必要です");
  return appendEvents(dir, project, (events) => {
    if (signed && readConfig(dir, project).projectId !== signed.projectId)
      throw failure(4, "納品前確認の指定が変わりました");
    if (hold) {
      requireHoldSupport(dir);
      return holdEvents(events, thread, reason, { origin: "human", proof });
    }
    if (pendingDiscard(events, thread)) throw failure(4, "閉じる案を確認中です");
    checkOpen(events, thread);
    const last = events.findLast((e) => e.thread === thread && e.kind === "delivery.hold");
    if (last?.hold !== true || (signed && last.seq !== signed.seq))
      throw failure(4, "納品前確認の指定が変わりました");
    return [
      { ...proof, origin: "human", kind: "delivery.hold", thread, hold, reason: holdReason(reason) },
    ];
  })[0]!;
}
