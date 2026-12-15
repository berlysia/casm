import { visible } from "./derive.ts";
import { COORD, type Event } from "./store.ts";

// thread.requested already has a durable identity across routing, approval and retries.
// A rerouted message only transfers that message, never the original assignment.
export function handoffs(events: Event[]) {
  const links = new Map<string, { to: string | null; seq: number }>();
  for (const e of visible(events)) {
    if (e.origin !== "agent") continue;
    if (e.kind === "thread.handoff" && e.thread && e.from === COORD && typeof e.to === "string")
      links.set(e.thread, { to: e.to, seq: e.seq });
    if (e.kind === "thread.requested" && e.thread === COORD && typeof e.handoffFrom === "string") {
      if (events.some((r) => r.kind === "thread.refused" && r.about === e.seq)) {
        links.delete(e.handoffFrom);
        continue;
      }
      const created = events.filter(
        (r) => r.kind === "thread.created" && r.requestSeq === e.seq && r.seq > e.seq,
      );
      links.set(e.handoffFrom, {
        to: created.length === 1 ? (created[0]!.thread ?? null) : null,
        seq: e.seq,
      });
    }
  }
  return links;
}
