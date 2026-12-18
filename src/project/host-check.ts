// Host checks (delivery verify and work-in-progress preview) run outside the worker sandbox and
// load the whole machine. Allow one at a time across every project on the host.
//
// Occupancy comes from the ledgers: a started check whose child process is still alive. A crashed
// hub or check child leaves nothing to clean up. The keyed lock only serializes the decision and
// the spawn; its owner is the allocating process, so a dead owner's lock is taken over.
import { acquireKeyedLock } from "../state.ts";
import { listProjects, readEvents, runningHostCheck } from "./store.ts";

export const HOST_CHECK_WAIT = "ほかの検査の終了待ち";

// Approved deliveries go first: a person is waiting and main keeps moving under them. Next comes
// the one review check a coordinator moved to the front (verify.prioritize), then review checks
// and previews in one first-come queue.
export type HostCheckKind = "approved" | "review" | "preview";

// The caller's place, read from its ledger so that it outlives the hub's memory.
// since: when this wait was first recorded (verify.waiting or preview.waiting).
// first: when the coordinator moved this review check to the front.
export type HostCheckPlace = { since?: number; first?: number };

type Waiter = { rank: number; since: number; seen: number };
// Kept by the allocating process (the single hub). It only says who is still asking: the order
// comes from the ledgers, so a waiter that stepped away keeps its place when it asks again.
const waiters = new Map<string, Waiter>();
// A waiter the hub stopped asking for (its thread went back to work or hit a conflict, approval,
// close) stops blocking others after this long.
const STALE_MS = 120_000;

export function hostCheckKey(dir: string, project: string, thread: string, kind: HostCheckKind) {
  return [dir, project, thread, kind].join("\0");
}
const dirOf = (key: string) => key.slice(0, key.indexOf("\0"));

export function waitingHostChecks(dir: string, now = Date.now()): number {
  let count = 0;
  for (const [key, waiter] of waiters)
    if (dirOf(key) === dir && now - waiter.seen <= STALE_MS) count++;
  return count;
}

export function withHostCheckLock<T>(dir: string, run: () => T): T {
  const release = acquireKeyedLock(dir, "host-check");
  try {
    return run();
  } finally {
    release();
  }
}

export function hostCheckRunning(dir: string) {
  return listProjects(dir).some((name) => {
    try {
      return runningHostCheck(readEvents(dir, name));
    } catch {
      return false;
    }
  });
}

// Call under withHostCheckLock. Returns null when this check may start now; otherwise registers
// the caller in the queue and returns the reason it waits. Call hostCheckStarted after a spawn.
export function hostCheckGate(
  dir: string,
  key: string,
  kind: HostCheckKind,
  now = Date.now(),
  place: HostCheckPlace = {},
) {
  const own = waiters.get(key);
  const first = kind === "review" ? place.first : undefined;
  const mine = {
    rank: kind === "approved" ? 0 : first !== undefined ? 1 : 2,
    since: first ?? place.since ?? own?.since ?? now,
    seen: now,
  };
  waiters.set(key, mine);
  for (const [other, waiter] of waiters)
    if (other !== key && now - waiter.seen > STALE_MS) waiters.delete(other);
  if (hostCheckRunning(dir)) return HOST_CHECK_WAIT;
  for (const [other, waiter] of waiters)
    if (
      other !== key &&
      dirOf(other) === dir &&
      (waiter.rank < mine.rank || (waiter.rank === mine.rank && waiter.since < mine.since))
    )
      return HOST_CHECK_WAIT;
  return null;
}

// A deferred review no longer competes for the slot. Its ledger keeps the original wait time.
export function withdrawHostCheck(key: string) {
  waiters.delete(key);
}

export const hostCheckStarted = withdrawHostCheck;

// For tests: forget the in-memory queue between cases.
export function resetHostCheckQueue() {
  waiters.clear();
}
