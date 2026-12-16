// The order the hub takes approved deliveries in, so the person may approve in any order.
// An approval already under way keeps its place. Among the rest, work that other threads wait
// on goes first, then work that overlaps fewer of the other approvals (each overlap is a later
// sync the worker resolves), then the order of receipt.
import { createHash } from "node:crypto";
import { repoGit } from "./git.ts";
import type { Event } from "./store.ts";
import type { DeliveryPlan, ThreadView } from "./types.ts";

type Candidate = Pick<DeliveryPlan, "repo" | "target" | "head" | "remoteId" | "intermediate">;
export type ChangedFiles<P extends Candidate = DeliveryPlan> = (plan: P) => string[] | null;

export function startedApproval(events: Event[], approval: Event): boolean {
  return events.some(
    (e) =>
      e.thread === approval.thread && e.kind === "delivery.progress" && e.seq > approval.seq,
  );
}

// Deliveries to one destination go one at a time; only these can make each other sync again.
export function destinationOf(plan: Candidate): string {
  return JSON.stringify([
    plan.intermediate ? plan.repo : (plan.remoteId ?? plan.repo),
    plan.target,
  ]);
}

// Avoid contacting the remote to build a full plan for each waiting worktree.
export function worktreeCandidate(events: Event[], env: NodeJS.ProcessEnv) {
  const origins = new Map<string, string | null>();
  return (view: ThreadView, tree: { repo: string; head: string }): Candidate | null => {
    const { repo, head } = tree;
    const base = events.findLast(
      (e) => e.seq === view.createdSeq || (e.kind === "thread.base" && e.thread === view.thread),
    )?.defaultBranch;
    const target = view.targetRef?.slice("refs/heads/".length) ?? base;
    if (typeof target !== "string") return null;
    const intermediate = typeof base === "string" && target !== base;
    if (!intermediate && !origins.has(repo)) {
      const url = repoGit(repo, ["remote", "get-url", "origin"], env).stdout?.trim();
      origins.set(repo, url ? createHash("sha256").update(url).digest("hex") : null);
    }
    return { repo, head, target, intermediate, remoteId: origins.get(repo) ?? null };
  };
}

// Threads not yet started that wait for this one's delivery, not only its report
// (waitingDependencies in diagnostics.ts): the others already run or start without it.
export function waitersOf(views: ThreadView[], thread: string): number {
  return views.filter(
    (view) =>
      view.thread !== thread &&
      view.state === "waiting" &&
      view.waitDelivery === true &&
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
  return [
    ...started,
    ...orderPending(rest, views, (approval) => approval.plan as DeliveryPlan, changed),
  ];
}

export function orderPending<T extends { thread?: string }, P extends Candidate>(
  items: T[],
  views: ThreadView[],
  planOf: (item: T) => P | null,
  changed: ChangedFiles<P>,
): T[] {
  if (items.length < 2) return items;
  const entries = items.map((item) => {
    const plan = planOf(item);
    return {
      item,
      destination: plan && destinationOf(plan),
      files: plan && changed(plan),
      waiters: waitersOf(views, String(item.thread)),
    };
  });
  const keyed = entries.map((entry) => {
    const mine = new Set(entry.files);
    const overlaps = entries.filter(
      (other) =>
        other !== entry &&
        other.destination === entry.destination &&
        other.files?.some((path) => mine.has(path)),
    ).length;
    return { ...entry, overlaps };
  });
  keyed.sort((a, b) => b.waiters - a.waiters || a.overlaps - b.overlaps);
  return keyed.map((entry) => entry.item);
}

// Paths the approved head changes since it forked from the target. The remote-tracking ref is
// preferred: a stale local branch would count the target's own later changes as overlaps.
const cache = new Map<string, string[] | null>();
export function changedFiles(env: NodeJS.ProcessEnv): ChangedFiles<Candidate> {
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
