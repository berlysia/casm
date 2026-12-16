// The order the hub takes approved deliveries in, so the person may approve in any order.
// An approval already under way keeps its place. Among the rest, work that other threads wait
// on goes first, then work that overlaps fewer of the other approvals (each overlap is a later
// sync the worker resolves), then the order of receipt.
import { repoGit } from "./git.ts";
import type { Event } from "./store.ts";
import type { DeliveryPlan, ThreadView } from "./types.ts";

export type ChangedFiles = (plan: DeliveryPlan) => string[] | null;

export function startedApproval(events: Event[], approval: Event): boolean {
  return events.some(
    (e) =>
      e.thread === approval.thread && e.kind === "delivery.progress" && e.seq > approval.seq,
  );
}

// Threads still to run or finish that name this one in after.
export function waitersOf(views: ThreadView[], thread: string): number {
  return views.filter(
    (view) =>
      view.thread !== thread &&
      view.state !== "done" &&
      view.state !== "failed" &&
      view.after.includes(thread),
  ).length;
}

export function orderApprovals(
  events: Event[],
  approvals: Event[],
  views: ThreadView[],
  changed: ChangedFiles,
): Event[] {
  const started = approvals.filter((approval) => startedApproval(events, approval));
  const rest = approvals.filter((approval) => !started.includes(approval));
  if (rest.length < 2) return [...started, ...rest];
  const files = new Map(
    rest.map((approval) => [approval, changed(approval.plan as DeliveryPlan)] as const),
  );
  const overlaps = (approval: Event) => {
    const mine = files.get(approval);
    if (!mine) return 0;
    const set = new Set(mine);
    return rest.filter((other) => {
      if (other === approval) return false;
      const theirs = files.get(other);
      return !!theirs && theirs.some((path) => set.has(path));
    }).length;
  };
  const keyed = rest.map((approval, index) => ({
    approval,
    index,
    waiters: waitersOf(views, String(approval.thread)),
    overlaps: overlaps(approval),
  }));
  keyed.sort(
    (a, b) => b.waiters - a.waiters || a.overlaps - b.overlaps || a.index - b.index,
  );
  return [...started, ...keyed.map((entry) => entry.approval)];
}

// Paths the approved head changes since it forked from the target. The remote-tracking ref is
// preferred: a stale local branch would count the target's own later changes as overlaps.
const cache = new Map<string, string[] | null>();
export function changedFiles(env: NodeJS.ProcessEnv): ChangedFiles {
  return (plan) => {
    const key = JSON.stringify([plan.repo, plan.target, plan.head]);
    if (cache.has(key)) return cache.get(key)!;
    let result: string[] | null = null;
    for (const ref of ["refs/remotes/origin/" + plan.target, "refs/heads/" + plan.target]) {
      const diff = repoGit(plan.repo, ["diff", "--name-only", "-z", ref + "..." + plan.head], env);
      if (diff.status !== 0) continue;
      result = diff.stdout.split("\0").filter((path) => path !== "");
      break;
    }
    if (cache.size >= 256) cache.delete(cache.keys().next().value!);
    cache.set(key, result);
    return result;
  };
}
