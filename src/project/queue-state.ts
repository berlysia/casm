// Fold the append-only control records without changing the identity of the original message.
import type { Event } from "./types.ts";

export function queueIndex(events: Event[]) {
  const withdrawn = new Set<number>();
  const rerouted = new Map<number, number>();
  const promoted = new Set<number>();
  const interrupted = new Set(
    events
      .filter((e) => e.kind === "turn.finished" && e.status === "interrupted")
      .map((e) => JSON.stringify([e.thread, e.casmId, e.turn])),
  );
  const replay = new Set<number>();
  const delivered = new Set<number>();
  const claims = new Map<number, Event>();
  const interrupting = new Set<number>();
  const nextInterrupt = new Map<string, number>();
  const refused = new Set<number>();
  for (const e of events) {
    if (
      e.thread &&
      (e.kind === "message.promoted" || (e.kind === "message" && e.interrupt === true))
    )
      nextInterrupt.set(e.thread, Date.parse(e.at) + 3000);
    if (e.kind === "message.withdrawn" || e.kind === "message.rerouted")
      for (const seq of Array.isArray(e.seqs) ? e.seqs : [Number(e.about)]) {
        withdrawn.add(seq);
        if (e.kind === "message.rerouted") rerouted.set(seq, e.seq);
      }
    if (e.kind === "message.promoted") promoted.add(Number(e.about));
    if (e.kind === "thread.refused") refused.add(Number(e.about));
    if ((e.kind === "coord.interrupt" || e.kind === "thread.interrupt") && Array.isArray(e.seqs))
      for (const seq of e.seqs) interrupting.add(seq);
    if (e.kind === "queue.claimed") claims.set(e.seq, e);
    if (e.kind === "queue.released" || e.kind === "delivered") claims.delete(Number(e.claim));
    if (e.kind === "delivered")
      for (const seq of e.seqs as number[]) {
        if (interrupted.has(JSON.stringify([e.thread, e.casmId, e.turn]))) replay.add(seq);
        else delivered.add(seq);
      }
  }
  const reserved = new Set([...claims.values()].flatMap((e) => e.seqs as number[]));
  return {
    withdrawn,
    rerouted,
    promoted,
    delivered,
    refused,
    claims,
    reserved,
    interrupting,
    replay,
    nextInterrupt,
  };
}
export type QueueIndex = ReturnType<typeof queueIndex>;
