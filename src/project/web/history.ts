import { failure } from "../../state.ts";
import type { Event } from "../types.ts";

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
