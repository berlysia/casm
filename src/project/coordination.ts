import { isBlocking, visible } from "./derive.ts";
import type { Event, ThreadView } from "./types.ts";
import type { NewEvent } from "./store.ts";

// The Hub already polls every active project. No model call or extra ledger write on a normal sweep.
const REMINDER_MS = 15 * 60_000;

export function coordinationCheck(
  history: Event[],
  views: ThreadView[],
  now = Date.now(),
): NewEvent | null {
  const coord = views.find((v) => v.thread === "coord");
  if (!coord?.casmId || coord.state !== "idle" || coord.undelivered.length) return null;
  const waiting = views.filter(
    (v) =>
      v.role === "thread" &&
      v.state === "blocked" &&
      !v.undelivered.length &&
      !v.cards.some(isBlocking) &&
      !v.readNotice &&
      (v.waitFor === "human" || v.waitFor === "coordinator"),
  );
  if (!waiting.length) return null;

  const events = visible(history);
  // A missed reply does not acknowledge a change of settings for blocked workers.
  const lastCheck = events.findLast(
    (e) => e.kind === "coordination.check" && Array.isArray(e.targets),
  )?.seq ?? 0;
  let changed = 0;
  let verify: unknown = null;
  let policy: unknown;
  for (const e of events) {
    if (e.origin !== "human") continue;
    if (e.kind === "verify.changed") {
      if (JSON.stringify(verify) !== JSON.stringify(e.verify)) changed = e.seq;
      verify = e.verify;
    }
    if (e.kind === "policy.changed") {
      if (JSON.stringify(policy) !== JSON.stringify(e.policy)) changed = e.seq;
      policy = e.policy;
    }
  }
  const busy = views.some((v) => v.state === "working" || v.delivery?.owner === "hub");
  const targets: string[] = [];
  let settings = false;
  for (const v of waiting) {
    const report = events.findLast(
      (e) =>
        e.kind === "report" &&
        e.thread === "coord" &&
        e.about === v.thread &&
        e.state === "blocked" &&
        e.casmId === v.casmId &&
        e.turn === v.turns,
    );
    if (!report) continue;
    const receipt = events.findLast(
      (e) =>
        e.kind === "delivered" &&
        e.thread === "coord" &&
        Array.isArray(e.seqs) &&
        e.seqs.includes(report.seq),
    );
    if (!receipt) continue;
    if (changed > Math.max(lastCheck, receipt.seq)) {
      settings = true;
      targets.push(v.thread);
      continue;
    }
    // A person waiting to act, a response already sent, or work in progress is not a missed handoff.
    if (busy || v.waitFor !== "coordinator" || !(now - Date.parse(receipt.at) >= REMINDER_MS))
      continue;
    if (
      events.some(
        (e) =>
          e.seq > receipt.seq &&
          ((e.kind === "coordination.check" &&
            Array.isArray(e.targets) &&
            e.targets.includes(v.thread)) ||
            (e.kind === "reply" &&
              e.thread === "coord" &&
              e.casmId === receipt.casmId &&
              e.turn === receipt.turn)),
      )
    )
      continue;
    targets.push(v.thread);
  }
  // Only IDs go in the queue. Never forward a verify command or a policy approval proof.
  return targets.length
    ? { kind: "coordination.check", origin: "hub", thread: "coord", targets, settings }
    : null;
}
