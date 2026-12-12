import { cleanStaging } from "./files.ts";
import { queueIndex } from "./queue-state.ts";
import { randomUUID } from "node:crypto";
import {
  reserveInterrupt,
  claimDelivery,
  finishClaim,
  reconcileLaunches,
} from "./queue-control.ts";
import { approvedDelivery } from "./delivery-state.ts";
// casm project: the hub. A deterministic loop, not an agent: it opens requested threads, reports
// finished turns to the coordinator, and wakes threads that have undelivered events with one
// resume each. The ledger reserves each prompt before launch so a restarted hub can reconcile
// the session and turn before deciding whether to deliver its seqs again.
import { setTimeout as delay } from "node:timers/promises";
import { stamped } from "../progress.ts";
import { sanitize } from "./protocol.ts";
import { STATE_LABELS } from "./thread-state.ts";
import { MAX_ATTACHMENTS, type ThreadState } from "./types.ts";
import { registerRuntime } from "./runtime.ts";
import { milliseconds } from "../proc.ts";
import { cancel, resume } from "../run.ts";
import { acquireKeyedLock, keyedLockHeld, failure, errorMessage } from "../state.ts";
import type { Failure, SessionRecord } from "../state.ts";
import { wakeBody } from "./body.ts";
import { compactStep, compacting } from "./compact.ts";
import {
  deliverySummary,
  digest,
  processRequests,
  renewCoordinator,
  runsAsConfigured,
} from "./coordinator.ts";
import {
  activeWorkerSlots,
  slotsFull,
  unhandledRequests,
  verifyCandidate,
  waitingDependencies,
  wakeDecision,
  wakeHistory,
} from "./diagnostics.ts";
import { cardsOf, deriveAll, deriveThread, isOpen, visible } from "./derive.ts";
import type { ThreadView } from "./derive.ts";
import {
  append,
  appendEvents,
  COORD,
  listProjects,
  requireActiveProject,
  readEvents,
} from "./store.ts";
import type { Event, NewEvent, ProjectConfig } from "./store.ts";
import { memoryHead, processProposals } from "./memory.ts";
import { record as recordOutcome } from "./route.ts";
import { failedTurnProblem, newThread, recordLookup, startWaiting } from "./thread.ts";
import { sshWatcher } from "./ssh-watch.ts";
import type { SshGate } from "./ssh-watch.ts";
import { isSshLocked, observeCheckout, resumeLocationProblem } from "./git.ts";
import { observedDelivery, resumeDeliveries } from "./delivery.ts";
import { startVerifies, verifyConfig, verifyOf } from "./verify.ts";
import { collectClaims, retractStale, steerRunning } from "./steer.ts";

export type HubOptions = {
  project?: string;
  once: boolean;
  maxConcurrent: number;
  // Lines for the person running the hub; stderr by default.
  report?: (text: string) => void;
};
const COORD_FAILURE_LIMIT = 3;
const REPORTED: ReadonlySet<string> = new Set([
  "blocked",
  "review_ready",
  "failed",
  "paused",
  "done",
]);
function views(dir: string, project: string): { events: Event[]; list: ThreadView[] } {
  const events = readEvents(dir, project);
  return { events, list: deriveAll(events, recordLookup(dir)) };
}
function failOrphans(dir: string, project: string, list: ThreadView[], graceMs: number): void {
  const now = Date.now();
  const lookup = recordLookup(dir);
  for (const view of list) {
    if (view.thread === COORD || view.casmId === null || view.createdAt === null) continue;
    if (view.state !== "working" || view.after.length > 0) continue;
    if (lookup(view.casmId) !== null || keyedLockHeld(dir, "launch:" + view.casmId)) continue;
    if (now - Date.parse(view.createdAt) < graceMs) continue;
    appendEvents(dir, project, (events) =>
      recordLookup(dir)(view.casmId!) ||
      deriveThread(events, view.thread, recordLookup(dir)).state !== "working"
        ? []
        : [{ kind: "thread.failed", origin: "hub", thread: view.thread, reason: "no record" }],
    );
  }
}
function reports(
  events: Event[],
  view: ThreadView,
  closed?: NewEvent,
  recipients = [COORD],
): NewEvent[] {
  const state = closed ? "done" : view.state;
  const card = view.cards.find(isOpen);
  return recipients
    .filter(
      (thread) =>
        !events.some(
          (e) =>
            e.kind === "report" &&
            e.thread === thread &&
            e.about === view.thread &&
            e.state === state &&
            (closed !== undefined || (e.casmId === view.casmId && e.turn === view.turns)),
        ),
    )
    .map((thread) => ({
      kind: "report",
      origin: "hub",
      thread,
      about: view.thread,
      state,
      casmId: view.casmId,
      turn: view.turns,
      ...(closed
        ? {
            verdict: closed.verdict ?? null,
            merged: closed.merged ?? null,
            auto: closed.auto === true,
          }
        : card
          ? { card: card.card }
          : {}),
    }));
}

function automaticClose(
  view: ThreadView,
  record: SessionRecord | null,
  observed: NewEvent | null,
): NewEvent | null {
  if (
    record?.status !== "done" ||
    record.turns.at(-1)?.status !== "done" ||
    ["working", "waiting", "failed", "done"].includes(view.state) ||
    view.cards.some(isOpen) ||
    view.undelivered.length > 0
  )
    return null;

  if (record.mode !== "read-only")
    return record.worktree?.head === observed?.head ? observed : null;
  if (
    view.state !== "review_ready" &&
    !(view.state === "idle" && view.turns > 0 && record.reason !== "interrupted")
  )
    return null;
  return { kind: "thread.closed", origin: "hub", thread: view.thread, auto: true };
}

function reportAndClose(
  dir: string,
  project: string,
  config: ProjectConfig,
  env: NodeJS.ProcessEnv,
  ssh?: SshGate,
): void {
  const { events: initialEvents, list } = views(dir, project);
  // All recipients of a completion are written in one append. A restart can skip that whole fan-out.
  const reportedDone = new Set(
    initialEvents
      .filter((e) => e.kind === "report" && e.thread === COORD && e.state === "done")
      .map((e) => e.about),
  );
  for (const candidate of list.toSorted(
    (a, b) => Number(b.state === "done") - Number(a.state === "done"),
  )) {
    if (
      candidate.thread === COORD ||
      reportedDone.has(candidate.thread) ||
      ["working", "waiting"].includes(candidate.state)
    )
      continue;
    const observed =
      candidate.state !== "done" &&
      candidate.casmId &&
      !ssh?.blocked(candidate.thread) &&
      !approvedDelivery(initialEvents, candidate.thread)
        ? observedDelivery(recordLookup(dir)(candidate.casmId), config.defaultBranch, env, ssh)
        : null;
    appendEvents(dir, project, (events) => {
      const lookup = recordLookup(dir);
      const view = deriveThread(events, candidate.thread, lookup);
      const out = REPORTED.has(view.state) && view.state !== "done" ? reports(events, view) : [];
      let closed: NewEvent | undefined = events.find(
        (e) => e.kind === "thread.closed" && e.thread === view.thread,
      );
      if (!closed) {
        const record = view.casmId ? lookup(view.casmId) : null;
        if (view.state === "review_ready" && verifyConfig(config) && record?.worktree) {
          const result = verifyOf(events, view.thread);
          if (result?.state !== "passed" || result.commit !== record.worktree.head) return out;
        }
        const auto = automaticClose(view, record, observed);
        if (!auto) return out;
        if (!REPORTED.has(view.state)) out.push(...reports(events, view));
        out.push(auto);
        closed = auto;
      }
      const recipients = new Set([COORD]);
      for (const link of events) {
        if (
          link.kind !== "thread.linked" ||
          link.from !== view.thread ||
          typeof link.to !== "string" ||
          link.to === COORD ||
          (typeof closed.seq === "number" && link.seq > closed.seq)
        )
          continue;
        const listener = deriveThread(events, link.to, lookup);
        if (
          listener.casmId &&
          lookup(listener.casmId) &&
          !["done", "failed", "waiting"].includes(listener.state)
        )
          recipients.add(link.to);
      }
      out.push(...reports(events, view, closed, [...recipients]));
      return out;
    });
  }
}

async function interruptCoordinator(
  dir: string,
  project: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const events = readEvents(dir, project);
  const view = deriveThread(events, COORD, recordLookup(dir));
  if (view.state !== "working" || !view.handle || !view.casmId) return;
  const record = recordLookup(dir)(view.casmId);
  if (record?.status !== "running") return;
  const turn = record.turns.length + 1;
  if (!view.undelivered.some((e) => e.interrupt === true)) return;
  if (reserveInterrupt(dir, project, view, turn))
    await cancel(view.handle, env, dir, { interrupted: true, turn });
}

function utcDay(at: string): string {
  return at.slice(0, 10);
}
// Agent messages to one thread beyond the daily limit are refused instead of delivered.
function limitSends(dir: string, project: string, config: ProjectConfig): void {
  appendEvents(dir, project, (all) => {
    const events = visible(all);
    const { refused, withdrawn } = queueIndex(events);
    const counts = new Map<string, number>();
    const out: NewEvent[] = [];
    for (const event of events) {
      if (event.kind !== "message" || event.origin !== "agent" || event.thread === COORD) continue;
      if (withdrawn.has(event.seq) || refused.has(event.seq)) continue;
      const key = `${event.thread}|${utcDay(event.at)}`;
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      if (count > config.autonomy.threadSendsPerDay)
        out.push({
          kind: "thread.refused",
          origin: "hub",
          thread: event.thread!,
          about: event.seq,
          reason: `more than ${config.autonomy.threadSendsPerDay} agent messages today`,
        });
    }
    return out;
  });
}
function permanent(error: Failure): boolean {
  return error.exitCode === 2 || error.exitCode === 5 || /Session not found/.test(error.message);
}

function interruptPriority(view: ThreadView): number {
  return Number(view.undelivered.some((e) => e.interrupt === true));
}

// Bound the disk and CLI inputs for one wake. Later messages keep their own
// queue controls until the Hub actually reserves their turn.
function deliveryBatch(events: Event[]): Event[] {
  if (events.reduce((n, e) => n + (e.attachments?.length ?? 0), 0) <= MAX_ATTACHMENTS)
    return events;
  const ordered = events.toSorted(
    (a, b) => Number(b.interrupt === true) - Number(a.interrupt === true),
  );
  let count = 0;
  const stop = ordered.findIndex((e) => {
    count += e.attachments?.length ?? 0;
    return count > MAX_ATTACHMENTS;
  });
  return ordered.slice(0, stop);
}

async function wake(
  dir: string,
  env: NodeJS.ProcessEnv,
  project: string,
  config: ProjectConfig,
  canStart: (thread: string) => boolean,
): Promise<number> {
  const { events, list } = views(dir, project);
  const cards = cardsOf(visible(events));
  const byThread = new Map(list.map((view) => [view.thread, view]));
  let woke = 0;
  const compact = compacting(events) !== null;
  const candidates = list
    .map((view) => ({
      view,
      decision: wakeDecision(view, compact, config.autonomy.coordinatorTurns, events),
    }))
    .filter(({ decision }) => decision === "ready" || decision === "pause")
    .toSorted(
      ({ view: a }, { view: b }) =>
        // Visit the coordinator before a full thread pool can end the sweep.
        Number(b.thread === COORD) - Number(a.thread === COORD) ||
        interruptPriority(b) - interruptPriority(a) ||
        a.undelivered[0]!.seq - b.undelivered[0]!.seq,
    );
  const head = memoryHead(dir, project);
  for (const { view, decision } of candidates) {
    if (!canStart(view.thread)) break;
    const pending = deliveryBatch(view.undelivered);
    if (decision === "pause") {
      const coord = view.thread === COORD;
      const kind = coord ? "coordinator.paused" : "thread.paused";
      appendEvents(dir, project, (latest) =>
        latest.some(
          (e) =>
            e.kind === kind && (coord || e.thread === view.thread) && e.seq > view.lastHumanSeq,
        )
          ? []
          : [
              {
                kind,
                origin: "hub",
                thread: view.thread,
                reason: `woken ${view.autonomousWakes} times without the person; ${coord ? "say" : "send"} something to resume`,
              },
            ],
      );
      continue;
    }
    const recovering = view.thread === COORD && view.state === "failed";
    const previous = view.casmId ? recordLookup(dir)(view.casmId) : null;
    const interrupted = previous?.reason === "interrupted" && !recovering;
    const coordPrevious = view.thread === COORD ? previous : null;
    // A replacement session also needs the complete previous prompt, including handoff or a direct brief.
    const renewing = interrupted && coordPrevious !== null && coordPrevious.nativeId === null;
    // The person switched the coordinator's agent, model or effort (setCoordinator): this wake
    // starts a session on the new choice with the ledger digest instead of resuming the old one.
    const switching =
      coordPrevious !== null &&
      !renewing &&
      !recovering &&
      !runsAsConfigured(coordPrevious, config);
    const replayed = renewing
      ? new Set(
          events
            .filter(
              (e) =>
                e.kind === "delivered" &&
                e.casmId === coordPrevious!.casmId &&
                e.turn === view.turns,
            )
            .flatMap((e) => e.seqs as number[]),
        )
      : null;
    const check = verifyConfig(config);
    const body = wakeBody(
      project,
      view.thread,
      replayed ? pending.filter((e) => !replayed.has(e.seq)) : pending,
      cards,
      byThread,
      events,
      recovering
        ? digest(dir, project, "failed")
        : view.thread === COORD
          ? [deliverySummary(dir, project), head].filter(Boolean).join("\n\n")
          : head,
      check?.command.join(" ") ?? null,
      interrupted,
    );
    const workerEnv =
      body.tainted || (view.thread !== COORD && view.tainted)
        ? { ...env, CASM_PROJECT_TAINTED: "1" }
        : env;
    const fresh = recovering || renewing || switching || view.casmId === null;
    const casmId = fresh ? randomUUID() : view.casmId!;
    const prompt = renewing
      ? coordPrevious!.prompt + "\n\n" + body.text
      : switching
        ? digest(dir, project, "調整役の切り替え") + "\n\n" + body.text
        : body.text;
    const claim = claimDelivery(dir, project, view, pending, {
      casmId,
      turn: fresh ? 1 : (previous?.turns.length ?? view.turns) + 1,
      prompt,
    });
    if (!claim) continue;
    const attachments = [
      ...(renewing ? (coordPrevious?.attachments ?? []) : []),
      ...pending
        .filter((e) => e.kind === "message" && e.thread === view.thread)
        .flatMap((e) => e.attachments ?? []),
    ];
    try {
      if (recovering || renewing || switching) {
        await renewCoordinator(
          dir,
          workerEnv,
          project,
          renewing ? "interrupted" : recovering ? "failed" : "switch",
          prompt,
          "hub",
          {},
          recovering ? view.casmId! : undefined,
          casmId,
          attachments,
        );
      } else if (view.thread === COORD && view.casmId === null) {
        await newThread(dir, workerEnv, {
          project,
          casmId,
          agent: config.coordinator,
          ...(config.coordinatorModel === undefined ? {} : { model: config.coordinatorModel }),
          ...(config.coordinatorEffort === undefined ? {} : { effort: config.coordinatorEffort }),
          brief: prompt,
          attachments,
          title: "調整役",
          role: "coordinator",
          origin: "hub",
        });
      } else {
        if (view.state === "failed") {
          const problem = failedTurnProblem(events, view, previous);
          if (problem) throw failure(2, problem);
        }
        if (interrupted && previous && view.thread !== COORD) {
          const problem = resumeLocationProblem(previous);
          if (problem) throw failure(2, problem);
        }
        await resume(
          view.handle!,
          prompt,
          1800,
          workerEnv,
          dir,
          undefined,
          true,
          false,
          undefined,
          attachments,
        );
      }
      append(dir, project, finishClaim(claim, true));
      woke += 1;
    } catch (error) {
      reconcileLaunches(dir, project);
      const failed = error as Failure;
      if (failed.exitCode === 4 || recovering) continue;
      const reason = errorMessage(failed).slice(0, 500);
      if (view.thread === COORD) {
        // Failed wakes are kept in the ledger so --once runs and restarts count them too.
        if (view.casmId !== null)
          appendEvents(dir, project, (latest) => {
            const before = wakeHistory(visible(latest), COORD).wakeFailures;
            return [
              { kind: "wake.failed", origin: "hub", thread: COORD, reason },
              ...(before + 1 >= COORD_FAILURE_LIMIT
                ? [{ kind: "coordinator.failed", origin: "hub" as const, reason }]
                : []),
            ];
          });
      } else if (permanent(failed))
        appendEvents(dir, project, (latest) =>
          latest.some((e) => e.thread === view.thread && e.kind === "thread.failed")
            ? []
            : [{ kind: "thread.failed", origin: "hub", thread: view.thread, reason }],
        );
      else
        append(dir, project, { kind: "wake.failed", origin: "hub", thread: view.thread, reason });
    }
  }
  return woke;
}

// Hands each closed thread with a verdict to the project's recorder, once (CP17).
function recordClosed(
  dir: string,
  env: NodeJS.ProcessEnv,
  project: string,
  config: ProjectConfig,
): void {
  if (config.recorder === undefined) return;
  const events = readEvents(dir, project);
  const lookup = recordLookup(dir);
  for (const closed of events) {
    if (closed.kind !== "thread.closed" || typeof closed.verdict !== "string") continue;
    const thread = closed.thread!;
    if (
      events.some(
        (e) => (e.kind === "recorder.done" || e.kind === "recorder.failed") && e.thread === thread,
      )
    )
      continue;
    const created = events.find((e) => e.kind === "thread.created" && e.thread === thread);
    const routed = events.find(
      (e) => e.kind === "thread.routed" && created !== undefined && e.about === created.requestSeq,
    );
    const request = routed === undefined ? undefined : events.find((e) => e.seq === routed.about);
    const casmId = typeof created?.casmId === "string" ? created.casmId : null;
    const record = casmId === null ? null : lookup(casmId);
    const outcome = recordOutcome(
      config,
      {
        project,
        thread,
        agent: created?.agent ?? null,
        model: record?.model ?? routed?.model ?? null,
        effort: record?.effort ?? routed?.effort ?? null,
        // kind and size come from an auto request; a thread opened by name has neither.
        kind: request?.workKind ?? null,
        size: request?.size ?? null,
        verdict: closed.verdict,
        turns: record?.turns.length ?? null,
      },
      env,
    );
    append(dir, project, {
      kind: outcome.ok ? "recorder.done" : "recorder.failed",
      origin: "hub",
      thread,
      ...(outcome.reason === null ? {} : { reason: outcome.reason }),
    });
  }
}

const stagingSweep = new Map<string, number>();

export async function sweep(
  dir: string,
  env: NodeJS.ProcessEnv,
  project: string,
  options: HubOptions,
  stopping = () => false,
  ssh?: SshGate,
): Promise<number> {
  const release = acquireKeyedLock(dir, `sweep:${project}`);
  try {
    const config = requireActiveProject(dir, project);
    const sweepKey = dir + "/" + project;
    if ((stagingSweep.get(sweepKey) ?? 0) <= Date.now()) {
      cleanStaging(dir, project);
      stagingSweep.set(sweepKey, Date.now() + 60 * 60 * 1000);
    }
    reconcileLaunches(dir, project);
    const graceMs = milliseconds(env, "CASM_HUB_GRACE_MS", 60_000);
    failOrphans(dir, project, views(dir, project).list, graceMs);
    processProposals(dir, project);
    const canStart = (thread?: string) =>
      !stopping() &&
      (thread === COORD || !slotsFull(activeWorkerSlots(dir).length, options.maxConcurrent));
    const snapshot = views(dir, project);
    const byThread = new Map(snapshot.list.map((v) => [v.thread, v]));
    const startable = snapshot.list.some((view) => {
      if (view.state !== "waiting") return false;
      const deps = waitingDependencies(view, byThread);
      return deps.length === 0 || deps.some((dep) => dep.state === "failed");
    });
    if (startable) await startWaiting(dir, env, project, canStart, ssh);
    if (stopping()) return 0;
    const requestEvents = visible(startable ? readEvents(dir, project) : snapshot.events);
    if (unhandledRequests(requestEvents).some((request) => request.cardId === null))
      await processRequests(dir, env, project, config, canStart, ssh);
    if (stopping()) return 0;
    limitSends(dir, project, config);
    try {
      if (!ssh?.blocked("checkout")) observeCheckout(config.repo, config.defaultBranch, env);
    } catch (error) {
      if (isSshLocked(error)) ssh?.wait("checkout", error);
      options.report?.(project + " の既定の枝を確認できません: " + errorMessage(error as Error));
    }
    resumeDeliveries(dir, project, views(dir, project).list, env, ssh);
    reportAndClose(dir, project, config, env, ssh);
    const review = views(dir, project);
    startVerifies(
      dir,
      env,
      project,
      config,
      review.list.filter((view) => verifyCandidate(view, review.events)),
    );
    await interruptCoordinator(dir, project, env);
    // Messages for running threads: claimed injections are recorded, stale inboxes taken back
    // before any wake below can start a later turn, then new messages are steered in.
    collectClaims(dir, project);
    retractStale(dir, project, recordLookup(dir));
    {
      const running = views(dir, project);
      await steerRunning(dir, env, project, running.list, running.events, recordLookup(dir));
    }
    recordClosed(dir, env, project, config);
    const latest = views(dir, project);
    const interrupted =
      latest.events.findLast((e) => e.kind === "turn.finished" && e.thread === COORD)?.status ===
      "interrupted";
    const compacted =
      !interrupted &&
      canStart(COORD) &&
      (await compactStep(dir, env, project, config, latest.list));
    return (compacted ? 1 : 0) + (await wake(dir, env, project, config, canStart));
  } finally {
    release();
  }
}

// What the person running the hub reads: each project's states when first seen, then each change.
type Seen = Map<string, Map<string, ThreadState>>;
function nameOf(view: ThreadView): string {
  return view.thread === COORD
    ? "調整役"
    : `${view.thread}「${sanitize(view.title).slice(0, 60)}」(${sanitize(view.agent)})`;
}
function label(state: ThreadState): string {
  return STATE_LABELS[state];
}
export function stateLines(dir: string, project: string, seen: Seen): string[] {
  const { list } = views(dir, project);
  const before = seen.get(project);
  seen.set(project, new Map(list.map((view) => [view.thread, view.state])));
  if (before === undefined) {
    const coord = list.find((view) => view.thread === COORD);
    const threads = list.filter((view) => view.thread !== COORD);
    const counts = (Object.keys(STATE_LABELS) as ThreadState[])
      .map((state) => [state, threads.filter((view) => view.state === state).length] as const)
      .filter(([, count]) => count > 0)
      .map(([state, count]) => `${label(state)} ${count}`);
    const waiting = coord?.undelivered.length ?? 0;
    return [
      `${project}: 調整役 ${coord === undefined || (coord.casmId === null && coord.state === "idle") ? "未起動" : label(coord.state)}${waiting > 0 ? `（未配送 ${waiting} 件）` : ""}、スレッド ${threads.length} 件${counts.length > 0 ? `（${counts.join("、")}）` : ""}`,
    ];
  }
  const lines: string[] = [];
  for (const view of list) {
    const old = before.get(view.thread);
    if (old === view.state) continue;
    const reason =
      view.reason !== null && ["failed", "paused", "blocked"].includes(view.state)
        ? `（${sanitize(view.reason).slice(0, 200)}）`
        : "";
    lines.push(
      old === undefined
        ? `${project} ${nameOf(view)}: 新しく増えた、${label(view.state)}${reason}`
        : `${project} ${nameOf(view)}: ${label(old)} → ${label(view.state)}${reason}`,
    );
  }
  return lines;
}

export async function runHub(
  dir: string,
  env: NodeJS.ProcessEnv,
  options: HubOptions,
): Promise<{ woke: number; relaunch?: true }> {
  if (options.project !== undefined) requireActiveProject(dir, options.project);
  const pollMs = milliseconds(env, "CASM_HUB_POLL_MS", 2000);
  const release = acquireKeyedLock(dir, "casm-hub", { attempts: 1 });
  const report = options.report ?? ((text: string) => stamped("hub", text));
  const seen: Seen = new Map();
  const tell = (project: string): void => {
    try {
      for (const line of stateLines(dir, project, seen)) report(line);
    } catch (error) {
      report(`${project}: 状態を読めない（${errorMessage(error as Error)}）`);
    }
  };
  let sleeper = new AbortController();
  const watcher = options.once ? null : sshWatcher(dir, env, () => sleeper.abort());
  let stop = false;
  const onSignal = (): void => {
    if (!stop) report("止める（動いている巡回が終わるまで待つ。エージェントは止めない）");
    stop = true;
    sleeper.abort();
    watcher?.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  // Returned from the loop and completed in finally, once the runtime record is released.
  const result: { woke: number; relaunch?: true } = { woke: 0 };
  let stopped: (() => boolean) | undefined;
  try {
    if (!options.once)
      stopped = registerRuntime(dir, "hub", env, { maxConcurrent: options.maxConcurrent });
    const first = options.project === undefined ? listProjects(dir) : [options.project];
    const scope =
      options.project === undefined ? `全プロジェクト ${first.length} 件` : options.project;
    report(
      options.once
        ? `一巡する（対象: ${scope}）`
        : `動き始めた（対象: ${scope}、${pollMs / 1000} 秒ごとに巡回、同時に動かすスレッドは ${options.maxConcurrent} まで）。状態が変わるたびにここへ書く。Ctrl-C で止まる`,
    );
    if (first.length === 0)
      report(
        "プロジェクトがまだない。casm project init <name> --cwd <repo> で作れば次の巡回で拾う",
      );
    for (const project of first) tell(project);
    for (;;) {
      watcher?.check();
      const projects = options.project === undefined ? listProjects(dir) : [options.project];
      for (const project of projects) {
        if (stop) break;
        try {
          result.woke += await sweep(
            dir,
            env,
            project,
            options,
            () => stop,
            watcher?.project(project),
          );
        } catch (error) {
          if (options.project !== undefined) throw error;
          report(`${project}: ${errorMessage(error as Error)}`);
        }
        tell(project);
      }
      if (options.once || stop) {
        report(`${stop ? "止まった" : "一巡した"}（起こしたエージェント ${result.woke} 回）`);
        return result;
      }
      try {
        await delay(pollMs, undefined, { signal: sleeper.signal });
      } catch (error) {
        if (!sleeper.signal.aborted) throw error;
      }
      sleeper = new AbortController();
      if (stop) {
        report(`止まった（起こしたエージェント ${result.woke} 回）`);
        return result;
      }
    }
  } finally {
    try {
      await watcher?.stop();
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      release();
      if (stopped?.()) {
        result.relaunch = true;
        report("新しいコードで起き直すために終わる（サービス管理が起こし直す）");
      }
    }
  }
}
