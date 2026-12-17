import { hiddenControl } from "../control.ts";
import { splitLines } from "../protocol.ts";
import type { RecordLookup } from "../derive.ts";
import type { Event } from "../types.ts";

const LIMIT = 20_000;
// The ledger has a turn's end before the session record has its text, so a page read between the
// two lacks it. Every later read looks at the newest turns again.
const RECHECK = 5;

// What each finished turn said last outside its @casm lines, by the seq of its turn.finished.
// The ledger keeps only the lines; the session record keeps these words.
export function turnAsides(
  page: Event[],
  rows: Event[],
  lookup: RecordLookup,
): Record<number, string> {
  const ended = (event: Event) => event.kind === "turn.finished";
  const asides: Record<number, string> = {};
  for (const event of new Set([...page.filter(ended), ...rows.filter(ended).slice(-RECHECK)])) {
    if (typeof event.casmId !== "string" || typeof event.turn !== "number") continue;
    const result = lookup(event.casmId)?.turns[event.turn - 1]?.result ?? "";
    // A turn whose lines could not be recorded keeps them in its result.
    const text = splitLines(result)
      .filter((line) => !hiddenControl(line))
      .join("\n")
      .trim();
    if (text) asides[event.seq] = text.length > LIMIT ? text.slice(0, LIMIT) + "…" : text;
  }
  return asides;
}
