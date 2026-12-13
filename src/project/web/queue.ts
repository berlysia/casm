import { projectMessages } from "../queue-view.ts";
import type { queueIndex } from "../queue-state.ts";
import { recordLookup } from "../thread.ts";
import type { Event, QueueMessage } from "../types.ts";

export function detailOnly(event: Event) {
  return (
    event.kind === "message.rerouted" ||
    event.kind === "message.withdrawn" ||
    event.kind === "message.promoted" ||
    event.kind === "queue.claimed" ||
    event.kind === "queue.released" ||
    ((event.kind === "coord.interrupt" || event.kind === "thread.interrupt") &&
      event.reason === "promoted")
  );
}

// Message identities affected by an append, including an older page already cached by a client.
export function changedMessages(all: Event[], after: number, queue: ReturnType<typeof queueIndex>) {
  const seqs = new Set<number>();
  const threads = new Set<string>();
  for (const e of all) {
    if (e.seq <= after) continue;
    if (e.kind === "message") seqs.add(e.seq);
    if (e.kind === "message.promoted" || (e.kind === "message" && e.interrupt === true))
      threads.add(e.thread!);
    if (["message.promoted", "message.withdrawn", "thread.refused"].includes(e.kind))
      seqs.add(Number(e.about));
    if (Array.isArray(e.seqs)) for (const seq of e.seqs) seqs.add(seq);
    if (
      [
        "thread.closed",
        "thread.failed",
        "thread.created",
        "thread.started",
        "turn.finished",
        "coordinator.renewed",
        "coordinator.failed",
        "state",
      ].includes(e.kind)
    )
      threads.add(e.thread ?? "coord");
  }
  return all.filter(
    (e) =>
      e.kind === "message" &&
      (seqs.has(e.seq) ||
        (threads.has(e.thread!) &&
          !queue.delivered.has(e.seq) &&
          !queue.withdrawn.has(e.seq) &&
          !queue.refused.has(e.seq))),
  );
}

// Native session readiness and the three-second throttle can change between ledger appends.
export function watchQueue(dir: string, project: string, initial: Event[]) {
  const first = projectMessages(dir, project, initial, recordLookup(dir));
  const waiting = new Map<number, QueueMessage>();
  const track = (e: QueueMessage) => {
    if ((e.origin === "human" || e.vouched) && e.canWithdraw && !e.interrupt && !e.canPromote)
      waiting.set(e.seq, e);
    else waiting.delete(e.seq);
  };
  for (const e of initial) {
    if (
      e.kind === "message" &&
      !first.index.delivered.has(e.seq) &&
      !first.index.withdrawn.has(e.seq)
    )
      track(first.message(e));
  }
  let cursor = initial.at(-1)?.seq ?? 0;
  return (all: Event[], appended: boolean) => {
    if (!appended && !waiting.size) return null;
    const projection = projectMessages(dir, project, all, recordLookup(dir));
    const updates = new Map<number, QueueMessage>();
    for (const e of waiting.values()) {
      const latest = projection.message(e);
      if (latest.canPromote || !latest.canWithdraw) updates.set(e.seq, latest);
    }
    if (appended)
      for (const e of changedMessages(all, cursor, projection.index))
        updates.set(e.seq, projection.message(e));
    cursor = all.at(-1)?.seq ?? cursor;
    for (const e of updates.values()) track(e);
    return updates.size ? { cursor, messages: [...updates.values()] } : null;
  };
}
