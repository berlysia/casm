import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { HANDED } from "../src/project/body.ts";
import { KNOWN, STALL_KIND, UNLISTED, unreadable } from "../src/project/derive.ts";
import { LOOKUP_KIND } from "../src/project/ledger-lookup.ts";
import { MEMORY_READ_KIND } from "../src/project/memory-read.ts";
import type { Event } from "../src/project/store.ts";

// Constants the sources use as a record kind. A new one fails below until it is listed here.
const CONSTANTS: Record<string, string> = { HANDED, STALL_KIND, LOOKUP_KIND, MEMORY_READ_KIND };
// Worker operations ingest.ts writes under their own name (`{ kind, ...common }`).
const PASSED_THROUGH = ["ask", "resolution.check", "post", "progress", "state", "handoff", "reply"];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return path.includes(join("web", "client")) ? [] : sources(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

// Every object literal with both `kind` and `origin` is a ledger record (store.ts NewEvent).
function writtenKinds(): Map<string, string> {
  const found = new Map<string, string>();
  for (const path of sources(join(import.meta.dirname, "..", "src", "project"))) {
    const text = readFileSync(path, "utf8");
    for (const match of text.matchAll(/\bkind:\s*([^,{}\n]+?)\s*,[^{}]{0,400}?\borigin:/g)) {
      const expression = match[1]!;
      for (const literal of expression.matchAll(/"([a-z][a-z.]*)"/g)) found.set(literal[1]!, path);
      for (const name of expression.matchAll(/\b([A-Z][A-Z_]+)\b/g)) {
        const value = CONSTANTS[name[1]!];
        assert.ok(value, `${path}: list ${name[1]} in CONSTANTS`);
        found.set(value, path);
      }
    }
  }
  for (const kind of PASSED_THROUGH) found.set(kind, "ingest.ts");
  return found;
}

test("every kind the hub writes is read back, either visible or deliberately unlisted", () => {
  const kinds = writtenKinds();
  // The scan must still see the records it is meant to guard.
  for (const kind of ["thread.created", "thread.closed", HANDED, "capture.retention"])
    assert.ok(kinds.has(kind), kind);
  const missing = [...kinds].filter(([kind]) => !KNOWN.has(kind) && !UNLISTED.has(kind));
  assert.deepEqual(missing, [], "add each to derive.ts KNOWN, or UNLISTED if it has no view");
});

test("unlisted kinds stay out of the visible ledger but count as readable", () => {
  assert.ok(UNLISTED.has(HANDED));
  for (const kind of UNLISTED) assert.ok(!KNOWN.has(kind), kind);
  const at = new Date().toISOString();
  const event = (seq: number, kind: string, v = 1) =>
    ({ v, seq, at, kind, origin: "hub", thread: "t-00000001" }) as Event;
  assert.deepEqual(
    unreadable([event(1, HANDED), event(2, "post"), event(3, "post", 999), event(4, "x.y")]).map(
      (e) => e.seq,
    ),
    [3, 4],
  );
});
