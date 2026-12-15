// casm project: the hub reads GitHub's CI results for the project's watched branch and tells the
// coordinator when the latest completed run of a workflow turns red, turns green again, or when
// the results cannot be read. Reading uses the same gh the hub already uses for pull requests;
// no new credential. Only the transitions reach the ledger, so a quiet branch writes nothing.
import { spawnSync } from "node:child_process";
import { repoGit } from "./git.ts";
import {
  appendEvents,
  COORD,
  readEvents,
  validCi,
  type CiConfig,
  type ProjectConfig,
} from "./store.ts";
import type { Event } from "./types.ts";
import { errorMessage } from "../state.ts";

export const CI_DEFAULT_INTERVAL_SEC = 30 * 60;
export const CI_MIN_INTERVAL_SEC = 5 * 60;
// A read error is retried sooner; the coordinator hears of it only once it persists.
const RETRY_SEC = 5 * 60;
const UNREADABLE_AFTER = 3;
const RED = new Set(["failure", "timed_out", "startup_failure"]);

export type CiStatus = "failed" | "recovered" | "unreadable" | "readable";
type Run = {
  databaseId: number;
  workflowName: string;
  status: string;
  conclusion: string;
  headSha: string;
  event: string;
  createdAt: string;
  url: string;
};

// github.com origin as owner/name, or null for any other remote (the watch does not apply).
export function githubRepo(url: string): string | null {
  const match =
    /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/(?:[^/@]+@)?github\.com\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(
      url.trim(),
    );
  return match ? match[1]! : null;
}

function gh(args: string[], cwd: string, env: NodeJS.ProcessEnv): string {
  const res = spawnSync("gh", args, {
    cwd,
    env: { ...env, GH_PROMPT_DISABLED: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: 30_000,
  });
  if (res.status !== 0)
    throw new Error((res.stderr?.trim() || res.error?.message || "gh failed").slice(-300));
  return res.stdout;
}

// The latest completed run of each workflow on the branch, newest first as gh lists them.
export function latestRuns(
  repo: string,
  remote: string,
  branch: string,
  workflow: string | undefined,
  env: NodeJS.ProcessEnv,
): Run[] {
  const runs = JSON.parse(
    gh(
      [
        "run",
        "list",
        "--repo",
        remote,
        "--branch",
        branch,
        ...(workflow ? ["--workflow", workflow] : []),
        "--limit",
        "30",
        "--json",
        "databaseId,workflowName,status,conclusion,headSha,event,createdAt,url",
      ],
      repo,
      env,
    ),
  ) as Run[];
  if (!Array.isArray(runs)) throw new Error("gh run list did not return a list");
  const latest = new Map<string, Run>();
  for (const run of runs)
    if (run.status === "completed" && !latest.has(run.workflowName))
      latest.set(run.workflowName, run);
  return [...latest.values()];
}

function failedJobs(repo: string, remote: string, id: number, env: NodeJS.ProcessEnv): string[] {
  try {
    const { jobs } = JSON.parse(
      gh(["run", "view", String(id), "--repo", remote, "--json", "jobs"], repo, env),
    ) as { jobs: { name: string; conclusion: string }[] };
    return jobs.filter((job) => RED.has(job.conclusion)).map((job) => job.name);
  } catch {
    return [];
  }
}

function lastOf(events: Event[], match: (e: Event) => boolean): Event | undefined {
  return events.findLast((e) => e.kind === "ci.status" && match(e));
}

// What changed since the ledger last spoke for each workflow on this branch.
export function transitions(
  events: Event[],
  branch: string,
  runs: Run[],
  failed: (run: Run) => string[],
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const run of runs) {
    const last = lastOf(
      events,
      (e) =>
        e.branch === branch &&
        e.workflow === run.workflowName &&
        (e.status === "failed" || e.status === "recovered"),
    );
    const red = RED.has(run.conclusion);
    // A cancelled or skipped run says nothing about the branch; the last word stands.
    if (!red && run.conclusion !== "success") continue;
    if (red ? last?.runId === run.databaseId : last?.status !== "failed") continue;
    out.push({
      status: red ? "failed" : "recovered",
      branch,
      workflow: run.workflowName,
      runId: run.databaseId,
      conclusion: run.conclusion,
      sha: run.headSha,
      trigger: run.event,
      url: run.url,
      runAt: run.createdAt,
      ...(red ? { jobs: failed(run) } : {}),
    });
  }
  return out;
}

type Watch = { next: number; errors: number };
const watches = new Map<string, Watch>();

export function ciSettings(config: ProjectConfig): CiConfig | null {
  // A hand-edited setting that does not validate keeps the default watch rather than silence it.
  const ci = config.ci !== undefined && validCi(config.ci) ? config.ci : {};
  return ci.off ? null : ci;
}

// Called once per sweep (outside the sweep lock); does nothing until the interval has passed.
export function watchCi(
  dir: string,
  env: NodeJS.ProcessEnv,
  project: string,
  config: ProjectConfig,
  report?: (text: string) => void,
  now = Date.now(),
): void {
  const settings = ciSettings(config);
  if (!settings) return;
  const key = dir + "/" + project;
  const watch = watches.get(key) ?? { next: 0, errors: 0 };
  watches.set(key, watch);
  if (now < watch.next) return;
  const interval: number = Math.max(
    CI_MIN_INTERVAL_SEC,
    settings.intervalSec ?? CI_DEFAULT_INTERVAL_SEC,
  );
  watch.next = now + interval * 1000;
  const origin = repoGit(config.repo, ["remote", "get-url", "origin"], env);
  const remote = origin.status === 0 ? githubRepo(origin.stdout ?? "") : null;
  if (!remote) return;
  // The local origin/HEAD only: a network lookup here could wait on an SSH key.
  const head = repoGit(config.repo, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"], env);
  const tracked =
    head.status === 0 ? head.stdout.trim().replace(/^refs\/remotes\/origin\//, "") : "";
  const branch = settings.branch ?? (tracked || config.defaultBranch || "main");
  let runs: Run[];
  try {
    runs = latestRuns(config.repo, remote, branch, settings.workflow, env);
  } catch (error) {
    const reason = errorMessage(error as Error);
    watch.errors++;
    watch.next = now + Math.min(interval, RETRY_SEC) * 1000;
    report?.(project + " の CI の結果を読めません: " + reason);
    if (watch.errors >= UNREADABLE_AFTER)
      appendEvents(dir, project, (events) =>
        unreadable(events) ? [] : [note({ status: "unreadable", branch, reason })],
      );
    return;
  }
  watch.errors = 0;
  const failed = (run: Run) => failedJobs(config.repo, remote, run.databaseId, env);
  // gh runs before the ledger lock; the build below re-derives against the latest ledger.
  const pending = transitions(readEvents(dir, project), branch, runs, failed);
  const jobsOf = (run: Run) =>
    (pending.find((p) => p.runId === run.databaseId)?.jobs as string[] | undefined) ?? [];
  appendEvents(dir, project, (events) =>
    [
      ...(unreadable(events) ? [{ status: "readable", branch }] : []),
      ...transitions(events, branch, runs, jobsOf),
    ].map((line) => note(line)),
  );
}

function note(line: Record<string, unknown>) {
  return { kind: "ci.status", origin: "hub" as const, thread: COORD, ...line };
}

function unreadable(events: Event[]): boolean {
  const last = lastOf(events, (e) => e.status === "unreadable" || e.status === "readable");
  return last?.status === "unreadable";
}
