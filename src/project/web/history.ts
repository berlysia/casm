import { failure } from "../../state.ts";
import { queueIndex } from "../queue-state.ts";
import type { Event } from "../types.ts";
import { detailOnly } from "./queue.ts";
import type { PostPlace } from "./types.ts";

function integer(query: URLSearchParams, key: string) {
  const raw = query.get(key);
  if (raw === null) return undefined;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < (key === "afterSeq" ? 0 : 1))
    throw failure(2, `Invalid ${key}`);
  return n;
}

// Cursors refer to ledger sequence numbers, which stay stable as the hub appends new events.
export function eventPage(events: Event[], query: URLSearchParams) {
  const limit = integer(query, "limit");
  const before = integer(query, "beforeSeq");
  const after = integer(query, "afterSeq");
  if (after !== undefined) {
    if (limit !== undefined || before !== undefined) throw failure(2, "Conflicting event cursors");
    return { events: events.filter((event) => event.seq > after), olderBefore: null };
  }
  if (limit === undefined) {
    if (before !== undefined) throw failure(2, "beforeSeq requires limit");
    return { events };
  }
  if (limit > 200) throw failure(2, "Event limit exceeds 200");
  const end = before === undefined ? events.length : events.findIndex((e) => e.seq >= before);
  const stop = end < 0 ? events.length : end;
  const page = events.slice(Math.max(0, stop - limit), stop);
  return { events: page, olderBefore: stop > limit ? page[0]!.seq : null };
}

// Where the event a #number names can be read: its own conversation first, then the thread a
// report is about. Null when the ledger holds no such event.
export function postPlace(events: Event[], seq: number): PostPlace | null {
  const event = events.find((e) => e.seq === seq);
  if (!event) return null;
  const threads = [event.thread, event.kind === "report" ? event.about : undefined].filter(
    (id): id is string => typeof id === "string",
  );
  return {
    seq,
    kind: event.kind,
    threads: [...new Set(threads)],
    detail: detailOnly(event) || queueIndex(events).withdrawn.has(seq),
  };
}
