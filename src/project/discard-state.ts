import type { Event } from "./store.ts";

export function pendingDiscard(events: Event[], thread: string) {
  const last = events.findLast(
    (e) => e.thread === thread && (e.kind === "thread.closed" || e.kind.startsWith("discard.")),
  );
  if (last?.kind === "discard.proposed" || last?.kind === "discard.approved") return last;
}
