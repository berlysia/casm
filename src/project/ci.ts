// casm project: the hub reads GitHub's CI results for the project's watched branch and tells the
// coordinator when the latest completed run of a workflow turns red, turns green again, or when
// the results cannot be read. Reading uses the same gh the hub already uses for pull requests;
// no new credential. Only the transitions reach the ledger, so a quiet branch writes nothing.
import { spawnSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { repoGit } from "./git.ts";
import { sanitize, splitLines } from "./protocol.ts";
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
    ...(args.includes("--log-failed") ? { maxBuffer: 8 * 1024 * 1024 } : {}),
  });
  const code = (res.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ETIMEDOUT") throw new Error("gh が30秒で時間切れ");
  if (code === "ENOBUFS") throw new Error("gh の出力が上限を超えた");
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

// gh prefixes each line with job, step and timestamp. Never use a raw tail as a
// fallback: even a failed step can print commands, environment and passing tests.
const LOG_LIMIT = 2400;
function failureExcerpt(log: string): string {
  const selected: string[] = [];
  const titles = new Map<string, number>();
  let summary = false;
  let step = "";
  let context = 0;
  let size = 0;
  for (const raw of log.split("\n")) {
    const clean = stripVTControlCharacters(raw);
    const prefix = /^[^\t]*\t[^\t]*\t/.exec(clean)?.[0] ?? "";
    if (step !== prefix) {
      step = prefix;
      titles.clear();
      summary = false;
      context = 0;
    }
    const line = clean.slice(prefix.length)
      .replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, "")
      .trimEnd();
    if (!line.trim()) continue;
    const text = line.trimStart();
    if (text.startsWith("✖ failing tests:")) {
      summary = true;
      context = 0;
      continue;
    }
    if (/^(?:✔|✓|ok |# Subtest:|##\[error\]Process completed with exit code)/.test(text)) {
      context = 0;
      continue;
    }
    if (/^(?:test at |✖ |not ok |FAIL\b|❯ |\d+\) .* › )/.test(text)) {
      context = 12;
    } else if (/^(?:##\[error\]|(?:\w*Error|error)\b|fatal:)|\berror TS\d+:/.test(text)) {
      context = 8;
    } else if (context > 0 && /^\s/.test(line)) {
      context--;
    } else {
      context = 0;
      continue;
    }
    // Keep the spec reporter's second copy next to its location and error.
    if (text.startsWith("✖ ")) {
      const title = text.replace(/ \([\d.]+m?s\)$/, "");
      const earlier = titles.get(title);
      if (!summary) titles.set(title, selected.length);
      else if (earlier !== undefined) {
        size -= selected[earlier]!.length + 1;
        selected[earlier] = "";
        titles.delete(title);
      }
    }
    const part = sanitize(splitLines(line).join("\n"), true).slice(0, 500);
    selected.push(part);
    size += part.length + 1;
    if (size >= LOG_LIMIT) break;
  }
  return selected.filter(Boolean).join("\n").slice(0, LOG_LIMIT);
}

type Failure = { jobs: string[]; excerpt?: string; logError?: string; tainted: true };

function failureDetails(repo: string, remote: string, id: number, env: NodeJS.ProcessEnv): Failure {
  const jobs = failedJobs(repo, remote, id, env);
  try {
    const log = gh(["run", "view", String(id), "--repo", remote, "--log-failed"], repo, env);
    const excerpt = failureExcerpt(log);
    if (excerpt) return { jobs, excerpt, tainted: true };
    return {
      jobs,
      logError: log.trim() ? "ログから失敗箇所を特定できなかった" : "失敗したステップのログが空だった",
      tainted: true,
    };
  } catch (error) {
    const reason = sanitize(splitLines(errorMessage(error as Error)).join("\n"), true);
    return { jobs, logError: reason.slice(0, 300) || "ログの取得に失敗した", tainted: true };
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
  failed: (run: Run) => Failure,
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
      ...(red ? failed(run) : {}),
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
        unreadable(events) ? [] : [note({ status: "unreadable", branch, reason, tainted: true })],
      );
    return;
  }
  watch.errors = 0;
  // gh runs before the ledger lock; the build below re-derives against the latest ledger.
  const failures = new Map<number, Failure>();
  transitions(readEvents(dir, project), branch, runs, (run) => {
    const details = failureDetails(config.repo, remote, run.databaseId, env);
    failures.set(run.databaseId, details);
    return details;
  });
  appendEvents(dir, project, (events) =>
    [
      ...(unreadable(events) ? [{ status: "readable", branch }] : []),
      ...transitions(events, branch, runs, (run) =>
        failures.get(run.databaseId) ?? { jobs: [], logError: "ログの記録がない", tainted: true },
      ),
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
