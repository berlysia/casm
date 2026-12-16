import { isPersonMessage, visible } from "./derive.ts";
import { COORD, type Event, type NewEvent } from "./store.ts";

// A steering receipt can be collected after turn.finished. Index receipts and live/final
// replies first, then replay completed turns in order, even across turn-number resets.
export function unanswered(history: Event[]) {
  const events = visible(history).filter((e) => e.thread === COORD);
  const messages = new Map<number, Event>();
  const notices = new Map<number, number[]>();
  const reminded = new Set<number>();
  const renewed = new Set<unknown>();
  const received = new Map<string, number[]>();
  const replies = new Map<string, Event[]>();
  const key = (e: Event) => JSON.stringify([e.casmId, e.turn]);
  for (const e of events) {
    if (isPersonMessage(e)) messages.set(e.seq, e);
    if (e.kind === "coordinator.renewed") renewed.add(e.casmId);
    if (e.kind === "coordination.check" && e.origin === "hub" && Array.isArray(e.unanswered)) {
      notices.set(e.seq, e.unanswered);
      for (const seq of e.unanswered) reminded.add(seq);
    }
    if (e.kind === "delivered" && Array.isArray(e.seqs)) {
      const ids = received.get(key(e)) ?? [];
      for (const seq of e.seqs) {
        if (messages.has(seq) || notices.has(seq)) ids.push(seq);
      }
      if (ids.length) received.set(key(e), ids);
    }
    if (e.kind === "reply" && e.origin === "agent")
      replies.set(key(e), [...(replies.get(key(e)) ?? []), e]);
  }

  const open = new Map<number, Event>();
  for (const e of events) {
    if (e.kind !== "turn.finished" || e.status !== "done") continue;
    const ids = received.get(key(e)) ?? [];
    for (const seq of ids) {
      const message = messages.get(seq);
      if (message) open.set(seq, message);
    }
    for (const reply of replies.get(key(e)) ?? []) {
      // Untargeted replies cover the batch shown this turn (including a fresh digest),
      // never an unrelated report on a later turn.
      if (typeof reply.replyTo === "number") open.delete(reply.replyTo);
      else if (e.turn === 1 && renewed.has(e.casmId)) open.clear();
      else {
        for (const seq of ids) {
          open.delete(seq);
          for (const original of notices.get(seq) ?? []) open.delete(original);
        }
      }
    }
  }
  return { open, reminded };
}

export function replyReminders(events: Event[]): NewEvent[] {
  const { open, reminded } = unanswered(events);
  const messages = [...open.keys()].filter((seq) => !reminded.has(seq));
  return messages.length
    ? [{ kind: "coordination.check", origin: "hub", thread: COORD, unanswered: messages }]
    : [];
}
