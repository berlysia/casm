// casm project: the project's check command, run by the hub on a thread's branch once the thread
// says review_ready, so the coordinator hands the person work that has already been checked.
// The command comes from project.json (the person's file); it runs in the thread's worktree on
// the host, outside the worker sandbox, so direct external reads require approval.
import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { destinationOf, worktreeCandidate } from "./delivery-order.ts";
import { approvedDelivery, pendingApprovals } from "./delivery-state.ts";
import {
  hostCheckGate,
  hostCheckKey,
  hostCheckStarted,
  withdrawHostCheck,
  withHostCheckLock,
} from "./host-check.ts";
import { FILE_BYTES, putVerifyScene, putVerifyScreenshot, rasterMime } from "./files.ts";
import {
  FAILED_TESTS_MAX,
  failedTestsOf,
  flakyTests,
  scanFailedTests,
  testKey,
  type FailedTest,
} from "./failed-tests.ts";
import { git } from "./git.ts";
import { threadView } from "./thread.ts";
import { cliPath } from "../proc.ts";
import { errorMessage, processMatches, processStart, readRecord } from "../state.ts";
import { reviewReport, type ThreadView } from "./derive.ts";
import { withSeen } from "./taint-basis.ts";
import {
  autoAuthorized,
  appendEvents,
  COORD,
  readConfig,
  readEvents,
  validVerify,
} from "./store.ts";
import type { Event, NewEvent, ProjectConfig, VerifyConfig } from "./store.ts";
import type { DeliveryPlan, VerifyView } from "./types.ts";

export type { VerifyView } from "./types.ts";

export type { VerifyConfig } from "./store.ts";

// Keep old receipts valid only for commands whose stdout is still a log.
export function verifyKey(verify: VerifyConfig): string {
  return JSON.stringify(
    verify.screenshot ? { command: verify.command, screenshot: true } : verify.command,
  );
}

function approvedKey(plan: DeliveryPlan): string | undefined {
  if (!plan.hostVerify) return undefined;
  return verifyKey({ command: plan.hostVerify, screenshot: plan.hostScreenshot === true });
}

const TAIL = 4000;
const DEFAULT_TIMEOUT_SEC = 900;

export function verifyConfig(config: ProjectConfig): VerifyConfig | null {
  const verify = config.verify;
  return verify && validVerify(verify) ? verify : null;
}

// project.json names a check the hub cannot read. No check can pass until the person fixes it,
// so this is a stop for the person, not a wait the hub clears on its own.
export const VERIFY_CONFIG_INVALID =
  "検査の設定（project.json の verify）が読めないため、検査を実行できません。設定を直してください";

export function verifyConfigInvalid(config: ProjectConfig): boolean {
  return config.verify !== undefined && verifyConfig(config) === null;
}

// Bind the check to the argument vector, including whitespace inside individual arguments.
export function verifiedFor(
  events: Event[],
  thread: string,
  head: string,
  config: ProjectConfig,
): boolean {
  if (config.verify === undefined) return true;
  const verify = verifyConfig(config);
  const result = verifyOf(events, thread);
  const started = events.findLast((e) => e.kind === "verify.started" && e.about === thread);
  return (
    verify !== null &&
    result?.state === "passed" &&
    result.commit === head &&
    started?.commandKey === verifyKey(verify)
  );
}

// The latest check of a thread, as the window and the coordinator see it.
export function verifyOf(events: Event[], thread: string): VerifyView | null {
  const started = events.findLast((e) => e.kind === "verify.started" && e.about === thread);
  const skipped = events.findLast((e) => e.kind === "verify.skipped" && e.about === thread);
  if (skipped !== undefined && (started === undefined || skipped.seq > started.seq))
    return {
      state: "skipped",
      commit: (skipped.commit as string | undefined) ?? null,
      command: String(skipped.command ?? ""),
      exitCode: null,
      reason: String(skipped.reason ?? ""),
      tail: null,
      at: skipped.at,
      seq: skipped.seq,
    };
  if (started === undefined) return null;
  const finished = events.find((e) => e.kind === "verify.finished" && e.started === started.seq);
  if (finished === undefined)
    return {
      state: "running",
      commit: started.commit as string,
      command: String(started.command ?? ""),
      exitCode: null,
      reason: null,
      tail: null,
      at: started.at,
      seq: started.seq,
    };
  return {
    state: finished.ok === true ? "passed" : "failed",
    commit: started.commit as string,
    command: String(started.command ?? ""),
    exitCode: typeof finished.exitCode === "number" ? finished.exitCode : null,
    reason: (finished.reason as string | undefined) ?? null,
    tail: (finished.tail as string | undefined) ?? null,
    at: finished.at,
    seq: finished.seq,
  };
}

// A coordinator's request to check the same commit again, not yet taken by a started check.
export function pendingRetry(
  events: Event[],
  thread: string,
  commit: string,
  commandKey: string,
): Event | null {
  const retry = events.findLast((e) => e.kind === "verify.retry" && e.about === thread);
  if (!retry || retry.commit !== commit || retry.commandKey !== commandKey) return null;
  const taken = events.some(
    (e) => e.kind === "verify.started" && e.about === thread && e.seq > retry.seq,
  );
  return taken ? null : retry;
}

// A retry is asked after the report, so the thread may already wait for the coordinator
// (blocked) instead of sitting at review_ready. A running or finished thread is never checked.
export function retryAsked(view: ThreadView, events: Event[]): boolean {
  if (view.thread === COORD || ["working", "waiting", "done", "failed"].includes(view.state))
    return false;
  const retry = events.findLast((e) => e.kind === "verify.retry" && e.about === view.thread);
  return (
    retry !== undefined &&
    !events.some((e) => e.kind === "verify.started" && e.about === view.thread && e.seq > retry.seq)
  );
}

// A report whose only issue was the failed check it rests on (no rejected line, conflict or
// missing image beside it), answered by a retry of that very failure, asked after the report,
// that then passed on the current head. Delivery preparation need not wait for the thread to
// report again: the branch is the same and the check now passes. Any other issue waits for
// the coordinator.
export function retryCleared(events: Event[], view: ThreadView, report: Event): boolean {
  const check = verifyOf(events, view.thread);
  if (check?.state !== "passed" || check.commit !== view.delivery?.head) return false;
  const finished = events.find((e) => e.seq === check.seq);
  const retry =
    typeof finished?.retry === "number"
      ? events.find((e) => e.seq === finished.retry && e.kind === "verify.retry")
      : undefined;
  return (
    report.verifyOnly === true &&
    retry !== undefined &&
    retry.seq > report.seq &&
    retry.failed === report.verifySeq
  );
}

// Whether the coordinator may ask for one more check of head. Only a finished failure of the
// latest review check, on the thread's current head and the current command, once per commit
// and command. A check that needs the person's approval (external material) is never retried.
export function retryProblem(
  events: Event[],
  view: ThreadView,
  head: string,
  worktreeHead: string | null,
  config: ProjectConfig,
): string | { failed: Event; commandKey: string } {
  const verify = verifyConfig(config);
  if (view.unchanged) return "変更なしで完了したため検査は不要です";
  if (!verify) return "verify not configured";
  if (["working", "waiting", "done", "failed"].includes(view.state)) return "thread busy";
  if (worktreeHead === null || worktreeHead !== head) return "stale verify head";
  if (needsVerifyApproval(view, config, events)) return "verify needs approval";
  const check = verifyOf(events, view.thread);
  if (check?.state === "running" || verifyWaitOf(events, view.thread)) return "verify running";
  const started = events.findLast((e) => e.kind === "verify.started" && e.about === view.thread);
  const commandKey = verifyKey(verify);
  if (
    check?.state !== "failed" ||
    !started ||
    check.commit !== head ||
    started.commandKey !== commandKey ||
    started.approval !== undefined
  )
    return "no failed verify for head";
  if (
    events.some(
      (e) =>
        e.kind === "verify.retry" &&
        e.about === view.thread &&
        e.commit === head &&
        e.commandKey === commandKey,
    )
  )
    return "verify retry used";
  const failed = events.find((e) => e.kind === "verify.finished" && e.started === started.seq)!;
  return { failed, commandKey };
}

function headOf(path: string): string | null {
  const result = spawnSync("git", ["-C", path, "rev-parse", "HEAD"], { encoding: "utf8" });
  const head = result.status === 0 ? result.stdout.trim() : "";
  return /^[0-9a-f]{40,64}$/.test(head) ? head : null;
}

// The thread's latest wait for the host check slot, until a check starts or is skipped.
export function verifyWaitOf(events: Event[], thread: string): Event | null {
  const waiting = events.findLast((e) => e.kind === "verify.waiting" && e.about === thread);
  if (!waiting) return null;
  const later = events.some(
    (e) =>
      e.seq > waiting.seq &&
      e.about === thread &&
      (e.kind === "verify.started" || e.kind === "verify.skipped"),
  );
  return later ? null : waiting;
}

// The review check the coordinator moved to the front of the host queue: the project's latest
// verify.prioritize, until that thread's next check starts or is skipped, or the thread closes.
// A later one replaces it, so a project has at most one.
export function verifyPriorityOf(events: Event[]): Event | null {
  const latest = events.findLast((e) => e.kind === "verify.prioritize");
  if (!latest) return null;
  const thread = latest.thread;
  const ended = events.some(
    (e) =>
      e.seq > latest.seq &&
      ((e.about === thread && (e.kind === "verify.started" || e.kind === "verify.skipped")) ||
        (e.thread === thread && (e.kind === "thread.closed" || e.kind === "thread.failed"))),
  );
  return ended ? null : latest;
}

// Where a check stands in the host queue, from the ledger: when its open wait began and whether
// the coordinator moved it to the front. A thread that went back to work, hit a conflict or
// took in main keeps its wait open, so it takes its place back when it asks again.
function verifyPlace(events: Event[], thread: string, approval: number | undefined) {
  const prior = verifyWaitOf(events, thread);
  const first = approval === undefined ? verifyPriorityOf(events) : null;
  return {
    ...(prior && prior.approval === approval && { since: Date.parse(prior.at) }),
    ...(first?.thread === thread && { first: Date.parse(first.at) }),
  };
}

// Start the check when the host slot is free. Otherwise record once why it waits and let the
// next sweep ask again. A lazy commit (the merge to verify) is built only once the slot is granted.
function startVerify(
  dir: string,
  env: NodeJS.ProcessEnv,
  project: string,
  thread: string,
  verify: VerifyConfig,
  cwd: string,
  commit: string | (() => string),
  context:
    | { approval: number; base?: string; tree?: string }
    | { holdForReview: boolean; retry?: number },
): boolean {
  const approval = "approval" in context ? context.approval : undefined;
  const kind = approval === undefined ? "review" : "approved";
  const key = hostCheckKey(dir, project, thread, kind);
  return withHostCheckLock(dir, () => {
    const place = verifyPlace(readEvents(dir, project), thread, approval);
    const reason = hostCheckGate(dir, key, kind, Date.now(), place);
    if (reason !== null) {
      appendEvents(dir, project, (events) => {
        const prior = verifyWaitOf(events, thread);
        return prior && prior.approval === approval
          ? []
          : [
              {
                kind: "verify.waiting",
                origin: "hub",
                thread: COORD,
                about: thread,
                ...(approval !== undefined && { approval }),
                reason,
              },
            ];
      });
      return false;
    }
    const target = typeof commit === "string" ? commit : commit();
    const child = spawn(process.execPath, [cliPath, "__verify", dir, project, thread], {
      shell: false,
      detached: true,
      cwd,
      env,
      stdio: "ignore",
    });
    child.on("error", () => {
      // A child that never ran is closed as interrupted on the next sweep.
    });
    const pid = child.pid ?? null;
    child.unref();
    hostCheckStarted(key);
    appendEvents(dir, project, () => [
      {
        kind: "verify.started",
        origin: "hub",
        thread: COORD,
        about: thread,
        commit: target,
        command: verify.command.join(" "),
        commandKey: verifyKey(verify),
        ...context,
        pid,
        pidStart: pid === null ? null : processStart(pid),
      },
    ]);
    return true;
  });
}

// Use the same host slot and interrupted-child recovery as delivery checks.
// Only the publication decision should notify the coordinator.
export function startReleaseVerify(
  dir: string,
  env: NodeJS.ProcessEnv,
  project: string,
  about: string,
  verify: VerifyConfig,
  repo: string,
  commit: string,
) {
  startVerify(dir, env, project, about, verify, repo, commit, { holdForReview: true });
}

export function needsVerifyApproval(view: ThreadView, config: ProjectConfig, events: Event[]) {
  return view.directTainted || (view.tainted && !autoAuthorized(config, events));
}

// Bind the configured command to the approval and each isolated run to the effective commit.
// Use the same isolated checkout as integration verification, before any publication.
export function approvedHeadVerify(
  dir: string,
  project: string,
  thread: string,
  approval: Event,
  plan: DeliveryPlan,
  env: NodeJS.ProcessEnv,
): string {
  const config = readConfig(dir, project);
  const verify = verifyConfig(config);
  const external = needsVerifyApproval(
    threadView(dir, project, thread),
    config,
    readEvents(dir, project),
  );
  if (!plan.hostVerify && !config.verify && approval.verifyKey === null) return "passed";
  const key = plan.hostVerify ? approvedKey(plan) : external ? undefined : approval.verifyKey;
  if (!verify || approval.origin !== "human" || approval.auto || key !== verifyKey(verify))
    return "ホスト検査の設定が変わりました。納品案を再確認してください";
  const events = readEvents(dir, project);
  const started = events.findLast(
    (e) =>
      e.kind === "verify.started" &&
      e.about === thread &&
      e.approval === approval.seq &&
      e.commit === plan.head &&
      e.commandKey === key,
  );
  if (started) {
    const finished = events.find((e) => e.kind === "verify.finished" && e.started === started.seq);
    if (!finished) return "running";
    return finished.ok ? "passed" : "承認した作業ブランチのホスト検査に失敗しました";
  }
  if (verifyOf(events, thread)?.state === "running") return "running";
  return startVerify(dir, env, project, thread, verify, plan.repo, plan.head, {
    approval: approval.seq,
  })
    ? "running"
    : "waiting";
}

// Check the merge tree in an isolated checkout. The durable receipt binds the command
// and both parents so later sweeps can reuse the result while waiting for GitHub.
export function integrationVerify(
  dir: string,
  project: string,
  thread: string,
  approval: Event,
  plan: DeliveryPlan,
  base: string,
  tree: string,
  env: NodeJS.ProcessEnv,
): string {
  const config = readConfig(dir, project);
  if (config.verify === undefined) return "passed";
  const verify = verifyConfig(config);
  if (!verify) return "verify の設定を確認できません";
  const events = readEvents(dir, project);
  const view = threadView(dir, project, thread);
  if (
    needsVerifyApproval(view, config, events) &&
    (approval.origin !== "human" || approval.auto || approvedKey(plan) !== verifyKey(verify))
  )
    return "外の内容を読んだスレッドのため、統合結果をホストで検査できません";
  const started = events.findLast(
    (e) =>
      e.kind === "verify.started" &&
      e.about === thread &&
      e.approval === approval.seq &&
      e.base === base &&
      e.tree === tree &&
      e.commandKey === verifyKey(verify),
  );
  if (started) {
    const finished = events.find((e) => e.kind === "verify.finished" && e.started === started.seq);
    if (!finished) return "running";
    return finished.ok ? "passed" : "納品先との統合結果が verify に失敗しました";
  }
  if (verifyOf(events, thread)?.state === "running") return "running";
  const commit = () =>
    git(
      plan.repo,
      ["commit-tree", tree, "-p", base, "-p", plan.head, "-m", "Verify delivery " + thread],
      env,
    );
  return startVerify(dir, env, project, thread, verify, plan.repo, commit, {
    approval: approval.seq,
    base,
    tree,
  })
    ? "running"
    : "waiting";
}

// Hub step: start the check for each review_ready worktree thread whose branch head has not been
// checked yet. The run itself is a detached child, so a long test suite never holds the hub.
export function startVerifies(
  dir: string,
  env: NodeJS.ProcessEnv,
  project: string,
  config: ProjectConfig,
  list: ThreadView[],
): void {
  const verify = verifyConfig(config);
  const events = readEvents(dir, project);
  // A run whose child died without finishing (hub host restarted) is closed as interrupted.
  for (const started of events.filter((e) => e.kind === "verify.started")) {
    if (events.some((e) => e.kind === "verify.finished" && e.started === started.seq)) continue;
    if (processMatches(started.pid as number, (started.pidStart as string | null) ?? null))
      continue;
    appendEvents(dir, project, (latest) =>
      latest.some((e) => e.kind === "verify.finished" && e.started === started.seq)
        ? []
        : [finishedEvent(started, { ok: false, exitCode: null, reason: "interrupted" })],
    );
  }
  // Release reports waiting on a dead child even if checks were disabled meanwhile.
  if (verify === null) return;
  const command = verify.command.join(" ");
  const candidate = worktreeCandidate(events, env);
  for (const view of list) {
    if (
      view.thread === COORD ||
      view.casmId === null ||
      ["working", "waiting", "done", "failed"].includes(view.state)
    )
      continue;
    const progress = events.findLast(
      (e) => e.thread === view.thread && e.kind === "delivery.progress",
    );
    // A requested sync wakes a blocked worker who still has work to do.
    const updated = progress?.stage === "review" && !progress.syncRequest;
    if (view.state !== "review_ready" && !updated && !retryAsked(view, events)) continue;
    if (view.delivery?.stage === "conflict") continue;
    let worktree;
    try {
      worktree = readRecord(dir, view.casmId).worktree;
    } catch {
      continue;
    }
    if (worktree === null || worktree.removed || view.unchanged) continue;
    const commit = headOf(worktree.path);
    if (commit === null) continue;
    const latest = readEvents(dir, project);
    const approval = approvedDelivery(latest, view.thread);
    if (
      approval &&
      (latest.some((e) => e.kind === "verify.started" && e.approval === approval.seq) ||
        (approval.plan as DeliveryPlan).head !== commit)
    )
      continue;
    const outside = needsVerifyApproval(view, config, latest);
    const last = latest.findLast(
      (e) =>
        (e.kind === "verify.started" || e.kind === "verify.skipped") && e.about === view.thread,
    );
    const commandKey = verifyKey(verify);
    // Checked once per commit and command, unless the coordinator asked for one more run.
    const retry = outside ? null : pendingRetry(latest, view.thread, commit, commandKey);
    if (
      last?.commit === commit &&
      last.commandKey === commandKey &&
      (outside || last.kind !== "verify.skipped") &&
      !retry
    )
      continue;
    if (verifyOf(latest, view.thread)?.state === "running") continue;
    if (!retry && view.state !== "review_ready" && !updated) continue;
    // The report already reached the coordinator: hand the retried result to it directly.
    const holdForReview =
      !retry &&
      view.state === "review_ready" &&
      !approval &&
      !view.delivery?.syncedHeads &&
      !reviewReport(latest, view);
    if (outside) {
      appendEvents(dir, project, () => [
        {
          kind: "verify.skipped",
          holdForReview,
          origin: "hub",
          thread: COORD,
          about: view.thread,
          commit,
          command,
          commandKey,
          reason: withSeen("外部資料を参照したため、納品案の承認後にホストで検査します", view),
        },
      ]);
      continue;
    }
    if (!approval) {
      const pending = pendingApprovals(latest);
      const plan = pending.size > 0 && candidate(view, worktree);
      if (
        plan &&
        [...pending.values()].some(
          (other) => destinationOf(other.plan as DeliveryPlan) === destinationOf(plan),
        )
      ) {
        withdrawHostCheck(hostCheckKey(dir, project, view.thread, "review"));
        continue;
      }
    }
    startVerify(dir, env, project, view.thread, verify, worktree.path, commit, {
      holdForReview,
      ...(retry && { retry: retry.seq }),
    });
  }
}

function finishedEvent(
  started: Event,
  result: {
    ok: boolean;
    exitCode: number | null;
    reason: string | null;
    tail?: string;
    movedTo?: string | null;
  },
) {
  return {
    kind: "verify.finished",
    origin: "hub" as const,
    thread: COORD,
    about: started.about as string,
    started: started.seq,
    ...(started.holdForReview === true && { holdForReview: true }),
    ...(typeof started.retry === "number" && { retry: started.retry }),
    ok: result.ok,
    exitCode: result.exitCode,
    ...(result.reason === null ? {} : { reason: result.reason }),
    ...(result.tail === undefined ? {} : { tail: result.tail }),
    ...(result.movedTo === undefined ? {} : { movedTo: result.movedTo }),
  };
}

// What the ledger keeps about tests: the ones a failure named, and for a retry that passed, the
// ones its first failure named. Those failed and then passed on the same commit, so each is
// marked flaky with how many overturned failures have named it so far (failed-tests.ts
// flakyTests). A pass that is no retry keeps nothing.
export function testRecord(
  events: Event[],
  started: Event,
  ok: boolean,
  run: { failedTests: FailedTest[]; failedTestsMore: boolean },
): Record<string, unknown> {
  if (!ok) {
    if (!run.failedTests.length) return {};
    return {
      failedTests: run.failedTests,
      ...(run.failedTestsMore && { failedTestsMore: true }),
    };
  }
  if (typeof started.retry !== "number") return {};
  const retry = events.find((e) => e.seq === started.retry && e.kind === "verify.retry");
  const first = events.find((e) => e.seq === retry?.failed && e.kind === "verify.finished");
  if (!first) return {};
  const tests = failedTestsOf(first);
  const flaky = flakyTests(events, tests, first.seq);
  return {
    retriedTests: tests,
    ...(first.failedTestsMore === true && { retriedTestsMore: true }),
    ...(flaky.length > 0 && { flakyTests: flaky }),
  };
}

// The branch moved under the check, so the result says nothing about either commit.
// The next sweep sees a head it has not checked and starts the check again.
function movedReason(from: unknown, to: string | null): string {
  const short = (commit: unknown) => (typeof commit === "string" ? commit.slice(0, 7) : "不明");
  return `検査中に作業ブランチが更新されました（開始 ${short(from)} → 終了 ${short(to)}）。最新の作業ブランチは改めて検査します`;
}

// A finished check whose branch moved while it ran: not a verdict on the commit.
export function movedDuringCheck(events: Event[], started: number): boolean {
  return events.some(
    (e) => e.kind === "verify.finished" && e.started === started && e.movedTo !== undefined,
  );
}

// The detached child: waits for its verify.started line, runs the command in the worktree (its
// cwd) and records the outcome with the last lines of output.
export async function runVerify(dir: string, project: string, thread: string): Promise<void> {
  let started: Event | undefined;
  for (let attempt = 0; attempt < 100 && started === undefined; attempt++) {
    started = readEvents(dir, project).findLast(
      (e) => e.kind === "verify.started" && e.about === thread && e.pid === process.pid,
    );
    if (started === undefined) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (started === undefined) return;
  let checkout: string | undefined;
  try {
    if (started.approval !== undefined || releaseCheck(started)) {
      checkout = mkdtempSync(join(tmpdir(), "casm-verify-"));
      git(process.cwd(), ["clone", "--shared", "--no-checkout", "--", process.cwd(), checkout]);
      git(checkout, ["checkout", "--detach", String(started.commit)]);
    }
    const cwd = checkout ?? process.cwd();
    await withSceneBase(started, process.cwd(), () => checkCommit(dir, project, started, cwd));
  } catch (error) {
    appendEvents(dir, project, () => [
      finishedEvent(started, { ok: false, exitCode: null, reason: errorMessage(error as Error) }),
    ]);
  } finally {
    if (checkout) rmSync(checkout, { recursive: true, force: true });
  }
}

// The clone's own refs name the checked commit's branch as its default, so a picture of the
// scenes the branch changed would find none. An approved check passes what to compare with: the
// default branch's commit it was merged onto, if any, and the repository whose refs know the
// default branch. A release check takes no picture and gets neither.
export function sceneBaseEnv(started: Event, source: string): Record<string, string> {
  if (started.approval === undefined) return {};
  return {
    CASM_VERIFY_REFS: source,
    PEDUM_VERIFY_REFS: source,
    ...(typeof started.base === "string" && {
      CASM_VERIFY_BASE: started.base,
      PEDUM_VERIFY_BASE: started.base,
    }),
  };
}

// Set sceneBaseEnv for the command only while it runs, and put the earlier values back after,
// even when the check throws, so nothing is left for a later check in the same process.
export async function withSceneBase<T>(
  started: Event,
  source: string,
  run: () => Promise<T>,
): Promise<T> {
  const set = sceneBaseEnv(started, source);
  const before = Object.keys(set).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, set);
  try {
    return await run();
  } finally {
    for (const [key, value] of before)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
}

function releaseCheck(started: Event) {
  return String(started.about).startsWith("release:");
}

function commandFor(config: ProjectConfig, started: Event) {
  return releaseCheck(started) ? (config.release?.verify ?? null) : verifyConfig(config);
}

async function checkCommit(dir: string, project: string, started: Event, cwd: string) {
  const verify = commandFor(readConfig(dir, project), started);
  const before = headOf(cwd);
  if (verify === null || started.commandKey !== verifyKey(verify) || before !== started.commit) {
    const moved = verify !== null && started.commandKey === verifyKey(verify);
    appendEvents(dir, project, () => [
      finishedEvent(started, {
        ok: false,
        exitCode: null,
        reason: moved
          ? movedReason(started.commit, before)
          : "verify の設定または対象コミットが変わりました",
        ...(moved && { movedTo: before }),
      }),
    ]);
    return;
  }
  // Review and approved checks may leave one picture per scene beside the sheet; a release
  // check takes no picture, and a preview never passes this directory.
  const scenes =
    verify.screenshot && !releaseCheck(started)
      ? mkdtempSync(join(tmpdir(), "casm-verify-scenes-"))
      : undefined;
  let result;
  try {
    result = await runVerifyCommand(verify, cwd, undefined, { scenes });
  } finally {
    if (scenes) rmSync(scenes, { recursive: true, force: true });
  }
  const after = headOf(cwd);
  const moved = after !== started.commit;
  const passed = result.exitCode === 0 && !result.reason && !moved;
  appendEvents(dir, project, (events) => {
    if (events.some((e) => e.kind === "verify.finished" && e.started === started.seq)) return [];
    const current = commandFor(readConfig(dir, project), started);
    let reason = moved
      ? movedReason(started.commit, after) + (result.reason ? `\n${result.reason}` : "")
      : result.reason;
    const additions: NewEvent[] = [];
    if (passed && (!current || verifyKey(current) !== started.commandKey))
      reason = "verify の設定が変わりました";
    else if (passed && result.image) {
      // The sheet's receipt stays right before verify.finished, as capture retention expects.
      for (const { scene, data } of result.scenes)
        additions.push(putVerifyScene(dir, project, started, scene, data));
      additions.push(putVerifyScreenshot(dir, project, started, result.image));
    }
    const finished = finishedEvent(started, {
      ok: passed && reason === null,
      exitCode: result.exitCode,
      reason,
      tail: result.out.slice(-TAIL),
      ...(moved && { movedTo: after }),
    });
    Object.assign(finished, testRecord(events, started, finished.ok, result));
    if (!additions.length) return [finished];
    const sheet = additions.at(-1)!;
    const scenePaths = additions.slice(0, -1).map((put) => put.path);
    return [
      ...additions,
      { ...finished, screenshot: sheet.path, ...(scenePaths.length > 0 && { scenes: scenePaths }) },
    ];
  });
}

// Pictures a --screenshot check may add beside the sheet on stdout, one per scene. The hub makes
// an empty private directory outside the worktree and names it in CASM_VERIFY_SCENES (and the old
// PEDUM_ name). The command writes <scene>.png there: scene is 1-40 of a-z, 0-9 and "-", starting
// with a letter or digit. Each file is one whole PNG of at most FILE_BYTES; at most SCENE_MAX
// files and SCENE_TOTAL_BYTES together. Anything else in the directory fails the check. A passed
// check keeps them on the shelf as <thread>/verify-<seq>-<scene>.png, beside verify-<seq>.png.
// Without the variable (a preview, a release check, or no --screenshot) the command writes none.
export const SCENES_ENV = ["CASM_VERIFY_SCENES", "PEDUM_VERIFY_SCENES"] as const;
export const SCENE_MAX = 4;
export const SCENE_TOTAL_BYTES = 16 * 1024 * 1024;
const SCENE_FILE = /^([a-z0-9][a-z0-9-]{0,39})\.png$/;

export type ScenePicture = { scene: string; data: Buffer };

// Read the directory without following links; the reason when it holds anything but pictures.
export function readScenes(path: string): ScenePicture[] | string {
  if (!lstatSync(path).isDirectory()) return "場面ごとの PNG の置き場がディレクトリではありません";
  const names = readdirSync(path).toSorted();
  if (names.length > SCENE_MAX)
    return `場面ごとの PNG は ${SCENE_MAX} 枚までです（${names.length} 個のファイル）`;
  const scenes: ScenePicture[] = [];
  let total = 0;
  for (const name of names) {
    const scene = SCENE_FILE.exec(name)?.[1];
    const label = JSON.stringify(name.slice(0, 60));
    if (scene === undefined)
      return `場面ごとの PNG の名前が使えません: ${label}（a-z、0-9、- の 40 字以内に .png）`;
    let fd: number;
    try {
      fd = openSync(
        join(path, name),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch {
      return `場面ごとの PNG を読めません: ${label}`;
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return `場面ごとの PNG が通常のファイルではありません: ${label}`;
      total += stat.size;
      if (stat.size > FILE_BYTES || total > SCENE_TOTAL_BYTES)
        return `場面ごとの PNG が大きすぎます: ${label}（1 枚 8 MiB、合計 16 MiB まで）`;
      const data = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < data.length) {
        const count = readSync(fd, data, offset, data.length - offset, null);
        if (!count) return `場面ごとの PNG が読み取り中に変わりました: ${label}`;
        offset += count;
      }
      if (!singlePng(data)) return `場面ごとの PNG が 1 枚の PNG ではありません: ${label}`;
      scenes.push({ scene, data });
    } finally {
      closeSync(fd);
    }
  }
  return scenes;
}

// An aborted signal kills the whole process group; its reason becomes the result's reason.
// options.scenes is the directory for pictures per scene (see SCENES_ENV); only a --screenshot
// check reads it, and the variable never leaks in from the hub's own environment.
export async function runVerifyCommand(
  verify: VerifyConfig,
  cwd: string,
  signal?: AbortSignal,
  options: { scenes?: string | undefined } = {},
) {
  const env: NodeJS.ProcessEnv = { ...process.env, CI: process.env.CI ?? "1" };
  const scenesDir = verify.screenshot ? options.scenes : undefined;
  for (const key of SCENES_ENV)
    if (scenesDir) env[key] = scenesDir;
    else delete env[key];
  const timeoutMs = Math.min(Math.max(verify.timeoutSec ?? DEFAULT_TIMEOUT_SEC, 1), 7200) * 1000;
  const chunks: Buffer[] = [];
  let bytes = 0;
  // The whole log passes through here, so the failed tests are known beyond the kept tail.
  // Each stream keeps its own lines.
  const scans = { stdout: scanFailedTests(cwd), stderr: scanFailedTests(cwd) };
  const result = await new Promise<{ exitCode: number | null; reason: string | null; out: string }>(
    (resolve) => {
      let out = "";
      const devNull = openSync("/dev/null", "r");
      const child = spawn(verify.command[0]!, verify.command.slice(1), {
        shell: false,
        detached: true,
        cwd,
        stdio: [devNull, "pipe", "pipe"],
        env,
      });
      closeSync(devNull);
      const keep = (stream: "stdout" | "stderr") => {
        const decoder = new TextDecoder();
        return (chunk: Buffer): void => {
          const text = decoder.decode(chunk, { stream: true });
          scans[stream].push(text);
          out = (out + text).slice(-TAIL * 2);
        };
      };
      if (verify.screenshot) {
        child.stdout?.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes <= FILE_BYTES) chunks.push(chunk);
        });
      } else child.stdout?.on("data", keep("stdout"));
      child.stderr?.on("data", keep("stderr"));
      const stop = (reason: string): void => {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          // already gone
        }
        resolve({ exitCode: null, reason, out });
      };
      const timer = setTimeout(() => stop(`timed out after ${timeoutMs / 1000}s`), timeoutMs);
      const abort = (): void => {
        clearTimeout(timer);
        stop(String(signal?.reason ?? "aborted"));
      };
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
      child.once("error", (error) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolve({ exitCode: null, reason: errorMessage(error), out });
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolve({ exitCode: code, reason: null, out });
      });
    },
  );
  let image: Buffer | undefined;
  let scenes: ScenePicture[] = [];
  if (verify.screenshot && result.exitCode === 0 && result.reason === null) {
    if (bytes > FILE_BYTES) result.reason = "verify の PNG が 8 MiB を超えています";
    else {
      const data = Buffer.concat(chunks);
      if (singlePng(data)) image = data;
      else result.reason = "verify の標準出力に PNG が必要です";
    }
    if (image && scenesDir) {
      const read = readScenes(scenesDir);
      if (typeof read === "string") {
        result.reason = read;
        image = undefined;
      } else scenes = read;
    }
  }
  const out = scans.stdout.result();
  const err = scans.stderr.result();
  const all = [...new Map([...out.tests, ...err.tests].map((t) => [testKey(t), t])).values()];
  const failedTests = all.slice(0, FAILED_TESTS_MAX);
  const failedTestsMore = out.more || err.more || all.length > FAILED_TESTS_MAX;
  return { ...result, image, scenes, failedTests, failedTestsMore };
}

// Check framing without decompressing untrusted pixels. Reject extra stdout after IEND.
function singlePng(data: Buffer): boolean {
  if (data.length < 57 || !rasterMime("verify.png", data)) return false;
  let pixels = false;
  for (let offset = 8; offset + 12 <= data.length;) {
    const size = data.readUInt32BE(offset);
    const type = data.toString("latin1", offset + 4, offset + 8);
    if (offset === 8 && (type !== "IHDR" || size !== 13)) return false;
    offset += 12 + size;
    if (type === "IDAT" && size > 0) pixels = true;
    if (type === "IEND") return pixels && size === 0 && offset === data.length;
  }
  return false;
}
