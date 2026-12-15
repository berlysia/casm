// Host checks (delivery verify and work-in-progress preview) run outside the worker sandbox and
// load the whole machine. Allow one at a time across every project on the host.
//
// Occupancy comes from the ledgers: a started check whose child process is still alive. A crashed
// hub or check child leaves nothing to clean up. The keyed lock only serializes the decision and
// the spawn; its owner is the allocating process, so a dead owner's lock is taken over.
import { acquireKeyedLock } from "../state.ts";
import { listProjects, readEvents, runningHostCheck } from "./store.ts";

export const HOST_CHECK_WAIT = "ほかの検査の終了待ち";

// Approved deliveries go first: a person is waiting and main keeps moving under them.
// Review checks and previews share one first-come queue.
export type HostCheckKind = "approved" | "review" | "preview";
const RANK: Record<HostCheckKind, number> = { approved: 0, review: 1, preview: 1 };

type Waiter = { rank: number; since: number; seen: number };
// Kept by the allocating process (the single hub). A restarted hub rebuilds it on its next sweeps.
const waiters = new Map<string, Waiter>();
// A waiter the hub stopped asking for (approved elsewhere, closed, archived) stops blocking others.
const STALE_MS = 120_000;

export function hostCheckKey(dir: string, project: string, thread: string, kind: HostCheckKind) {
  return [dir, project, thread, kind].join("\0");
}
const dirOf = (key: string) => key.slice(0, key.indexOf("\0"));

export function withHostCheckLock<T>(dir: string, run: () => T): T {
  const release = acquireKeyedLock(dir, "host-check");
  try {
    return run();
  } finally {
    release();
  }
}

function hostCheckRunning(dir: string) {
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
export function hostCheckGate(dir: string, key: string, kind: HostCheckKind, now = Date.now()) {
  const own = waiters.get(key);
  const mine = { rank: RANK[kind], since: own?.since ?? now, seen: now };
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

export function hostCheckStarted(key: string) {
  waiters.delete(key);
}

// For tests: forget the in-memory queue between cases.
export function resetHostCheckQueue() {
  waiters.clear();
}
