// The coordinator's own notice of a card answer (`card.relayed`): planned on the answer itself,
// and written again by the hub when the first one was lost or can no longer do its job.
import { cardsOf, confirmsProceeding, deriveThread, relaysOf, visible } from "./derive.ts";
import type { Card, RecordLookup } from "./derive.ts";
import { wakeDecision } from "./diagnostics.ts";
import { queueIndex } from "./queue-state.ts";
import { COORD } from "./store.ts";
import type { Event, NewEvent } from "./store.ts";

// `direct`: the thread cannot take the answer, so the notice wakes the coordinator by itself.
export function relayEvent(card: Card, direct: boolean): NewEvent {
  return {
    kind: "card.relayed",
    origin: "hub",
    thread: COORD,
    about: card.thread,
    card: card.card,
    ...(direct && { direct: true }),
  };
}

// The notices the ledger still lacks, at most one per answer:
// - the answer was written but its notice was not (the append was cut short);
// - the thread ended before taking the answer, while the coordinator's notice was still waiting.
// Once a direct notice exists, or any notice reached the coordinator, nothing more is due.
// Answers from before notices carry no plan and are left alone.
export function missingRelays(events: Event[], lookup: RecordLookup): NewEvent[] {
  const known = visible(events);
  const answers = known.filter((e) => e.kind === "card.answered" && e.relay !== undefined);
  if (answers.length === 0) return [];
  const { delivered, reserved } = queueIndex(known);
  const relays = relaysOf(known);
  const cards = cardsOf(known);
  const taken = (seq: number) => delivered.has(seq) || reserved.has(seq);
  return answers.flatMap((answer) => {
    const card = cards.get(answer.card as string);
    if (card?.answered?.seq !== answer.seq) return [];
    const relay = relays.get(card.card);
    if (relay !== undefined && (relay.direct === true || taken(relay.seq))) return [];
    const missed =
      !taken(answer.seq) &&
      !confirmsProceeding(card, answer.option, answer.text) &&
      ended(events, card.thread, lookup);
    if (relay !== undefined && !missed) return [];
    return [relayEvent(card, missed || answer.relay === "direct")];
  });
}
// A failed turn the person's message is about to retry will still take the answer.
function ended(events: Event[], thread: string, lookup: RecordLookup): boolean {
  const decision = wakeDecision(deriveThread(events, thread, lookup), false, Infinity, events);
  return decision === "done" || decision === "failed";
}
