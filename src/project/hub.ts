import { approvedDelivery } from "./delivery-state.ts";
// casm project: the hub. A deterministic loop, not an agent: it opens requested threads, reports
// finished turns to the coordinator, and wakes threads that have undelivered events with one
// resume each. Delivery is at least once: a crash between the resume and its "delivered" record
// delivers the same seqs again, which the body's [seq N] markers let the reader see.
import { setTimeout as delay } from "node:timers/promises";
import { stamped } from "../progress.ts";
import { sanitize } from "./protocol.ts";
import { STATE_LABELS } from "./thread-state.ts";
import type { ThreadState } from "./types.ts";
import { registerRuntime } from "./runtime.ts";
import { milliseconds } from "../proc.ts";
import { cancel, resume } from "../run.ts";
import { acquireKeyedLock, errorMessage, listRecords, processMatches } from "../state.ts";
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
  cardsOf,
  currentSession,
  deriveAll,
  deriveThread,
  isHumanInput,
  isPersonMessage,
  isOpen,
  visible,
} from "./derive.ts";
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
import { newThread, recordLookup, startWaiting } from "./thread.ts";
import { observeCheckout } from "./git.ts";
import { observedDelivery, resumeDeliveries } from "./delivery.ts";
import { startVerifies, verifyConfig, verifyOf } from "./verify.ts";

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
    if (lookup(view.casmId) !== null) continue;
    if (now - Date.parse(view.createdAt) < graceMs) continue;
    appendEvents(dir, project, (events) =>
      events.some((e) => e.thread === view.thread && e.kind === "thread.failed")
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
      !approvedDelivery(initialEvents, candidate.thread)
        ? observedDelivery(recordLookup(dir)(candidate.casmId), config.defaultBranch, env)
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
  const turn = view.turns + 1;
  if (
    events.some((e) => e.kind === "coord.interrupt" && e.casmId === view.casmId && e.turn === turn)
  )
    await cancel(view.handle, env, dir, { interrupted: true, turn });
}

function utcDay(at: string): string {
  return at.slice(0, 10);
}
// Agent messages to one thread beyond the daily limit are refused instead of delivered.
function limitSends(dir: string, project: string, config: ProjectConfig, events: Event[]): void {
  const counts = new Map<string, number>();
  const refused = new Set(
    events.filter((e) => e.kind === "thread.refused").map((e) => e.about as number),
  );
  for (const event of visible(events)) {
    if (event.kind !== "message" || event.origin !== "agent" || event.thread === COORD) continue;
    if (refused.has(event.seq)) continue;
    const key = `${event.thread}|${utcDay(event.at)}`;
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    if (count > config.autonomy.threadSendsPerDay)
      append(dir, project, {
        kind: "thread.refused",
        origin: "hub",
        thread: event.thread!,
        about: event.seq,
        reason: `more than ${config.autonomy.threadSendsPerDay} agent messages today`,
      });
  }
}
function permanent(error: Failure): boolean {
  return error.exitCode === 2 || error.exitCode === 5 || /Session not found/.test(error.message);
}

function hasCompletion(view: ThreadView): boolean {
  return view.undelivered.some(
    (e) =>
      (e.kind === "report" && e.state === "done") ||
      (e.origin === "hub" && e.deliveryConflict === true),
  );
}

function interruptPriority(view: ThreadView): number {
  return Number(view.thread === COORD && view.undelivered.some((e) => e.interrupt === true));
}

function mayRecover(events: Event[]): boolean {
  const known = visible(events);
  const session = currentSession(known, COORD);
  if (!session) return false;
  if (
    session.kind !== "coordinator.renewed" ||
    session.origin !== "hub" ||
    session.reason !== "failed"
  )
    return true;
  // A new sweep (including after a hub restart) must not retry a failed first turn.
  return known.some(
    (e) =>
      e.kind === "turn.finished" &&
      e.thread === COORD &&
      e.casmId === session.casmId &&
      e.turn === 1 &&
      (e.status === "done" || e.status === "interrupted"),
  );
}

async function wake(
  dir: string,
  env: NodeJS.ProcessEnv,
  project: string,
  config: ProjectConfig,
  canStart: () => boolean,
): Promise<number> {
  const { events, list } = views(dir, project);
  const cards = cardsOf(visible(events));
  const byThread = new Map(list.map((view) => [view.thread, view]));
  let woke = 0;
  const candidates = list
    .filter((view) => view.undelivered.length > 0 && !approvedDelivery(events, view.thread))
    .filter((view) =>
      view.state === "failed"
        ? view.thread === COORD && mayRecover(events)
        : !["working", "waiting", "done"].includes(view.state),
    )
    .filter((view) => view.state !== "paused" || hasCompletion(view))
    .toSorted((a, b) => {
      return (
        interruptPriority(b) - interruptPriority(a) || a.undelivered[0]!.seq - b.undelivered[0]!.seq
      );
    });
  const head = memoryHead(dir, project);
  const compactInProgress = compacting(events) !== null;
  for (const view of candidates) {
    if (!canStart()) break;
    const pending = view.undelivered;
    const applyWakeLimit = !pending.some(isHumanInput) && !hasCompletion(view);
    if (
      view.thread !== COORD &&
      applyWakeLimit &&
      view.autonomousWakes >= config.autonomy.coordinatorTurns
    ) {
      // Threads waking each other along links without the person (CP16).
      appendEvents(dir, project, (latest) =>
        latest.some(
          (e) =>
            e.kind === "thread.paused" && e.thread === view.thread && e.seq > view.lastHumanSeq,
        )
          ? []
          : [
              {
                kind: "thread.paused",
                origin: "hub",
                thread: view.thread,
                reason: `woken ${view.autonomousWakes} times without the person; send something to resume`,
              },
            ],
      );
      continue;
    }
    if (view.thread === COORD) {
      // During a compact, what arrives waits for the new session.
      if (
        view.state !== "failed" &&
        compactInProgress &&
        !pending.some((e) => e.interrupt === true)
      )
        continue;
      if (view.casmId === null && !pending.some(isPersonMessage)) continue;
      if (applyWakeLimit && view.autonomousWakes >= config.autonomy.coordinatorTurns) {
        appendEvents(dir, project, (latest) =>
          latest.some((e) => e.kind === "coordinator.paused" && e.seq > view.lastHumanSeq)
            ? []
            : [
                {
                  kind: "coordinator.paused",
                  origin: "hub",
                  thread: COORD,
                  reason: `woken ${view.autonomousWakes} times without the person; say something to resume`,
                },
              ],
        );
        continue;
      }
    }
    const recovering = view.state === "failed";
    const previous = view.thread === COORD && view.casmId ? recordLookup(dir)(view.casmId) : null;
    const interrupted = previous?.reason === "interrupted" && !recovering;
    // A replacement session also needs the complete previous prompt, including handoff or a direct brief.
    const renewing = interrupted && previous.nativeId === null;
    // The person switched the coordinator's agent, model or effort (setCoordinator): this wake
    // starts a session on the new choice with the ledger digest instead of resuming the old one.
    const switching =
      previous !== null && !renewing && !recovering && !runsAsConfigured(previous, config);
    const replayed = renewing
      ? new Set(
          events
            .filter(
              (e) =>
                e.kind === "delivered" && e.casmId === previous.casmId && e.turn === view.turns,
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
      body.tainted || (interrupted && view.tainted) ? { ...env, CASM_PROJECT_TAINTED: "1" } : env;
    const seqs = pending.map((event) => event.seq);
    try {
      if (recovering || renewing || switching) {
        const prompt = renewing
          ? previous.prompt + "\n\n" + body.text
          : switching
            ? digest(dir, project, "調整役の切り替え") + "\n\n" + body.text
            : body.text;
        const casmId = await renewCoordinator(
          dir,
          workerEnv,
          project,
          renewing ? "interrupted" : recovering ? "failed" : "switch",
          prompt,
          "hub",
          {},
          recovering ? view.casmId! : undefined,
        );
        append(dir, project, {
          kind: "delivered",
          origin: "hub",
          thread: COORD,
          seqs,
          casmId,
          turn: 1,
        });
      } else if (view.thread === COORD && view.casmId === null) {
        const created = await newThread(dir, workerEnv, {
          project,
          agent: config.coordinator,
          ...(config.coordinatorModel === undefined ? {} : { model: config.coordinatorModel }),
          ...(config.coordinatorEffort === undefined ? {} : { effort: config.coordinatorEffort }),
          brief: body.text,
          title: "調整役",
          role: "coordinator",
          origin: "hub",
        });
        append(dir, project, {
          kind: "delivered",
          origin: "hub",
          thread: COORD,
          seqs,
          casmId: created.casmId,
          turn: 1,
        });
      } else {
        const record = await resume(view.handle!, body.text, 1800, workerEnv, dir, undefined, true);
        append(dir, project, {
          kind: "delivered",
          origin: "hub",
          thread: view.thread,
          seqs,
          casmId: record.casmId,
          turn: record.turns.length + 1,
        });
      }
      woke += 1;
    } catch (error) {
      const failed = error as Failure;
      if (failed.exitCode === 4 || view.state === "failed") continue;
      const reason = errorMessage(failed).slice(0, 500);
      if (view.thread === COORD) {
        // Failed wakes are kept in the ledger so --once runs and restarts count them too.
        if (view.casmId !== null)
          appendEvents(dir, project, (latest) => {
            const since = Math.max(
              latest.findLast((e) => e.thread === COORD && e.kind === "delivered")?.seq ?? 0,
              latest.findLast((e) => e.thread === COORD && e.kind === "coordinator.renewed")?.seq ??
                0,
            );
            const before = latest.filter(
              (e) => e.kind === "wake.failed" && e.thread === COORD && e.seq > since,
            ).length;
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

export async function sweep(
  dir: string,
  env: NodeJS.ProcessEnv,
  project: string,
  options: HubOptions,
  stopping = () => false,
): Promise<number> {
  const release = acquireKeyedLock(dir, `sweep:${project}`);
  try {
    const config = requireActiveProject(dir, project);
    const graceMs = milliseconds(env, "CASM_HUB_GRACE_MS", 60_000);
    failOrphans(dir, project, views(dir, project).list, graceMs);
    processProposals(dir, project);
    const canStart = () =>
      !stopping() &&
      listRecords(dir).filter(
        (record) =>
          record.project &&
          record.status === "running" &&
          processMatches(record.pid, record.processStart),
      ).length < options.maxConcurrent;
    await startWaiting(dir, env, project, canStart);
    if (stopping()) return 0;
    await processRequests(dir, env, project, config, canStart);
    if (stopping()) return 0;
    limitSends(dir, project, config, readEvents(dir, project));
    try {
      observeCheckout(config.repo, config.defaultBranch, env);
    } catch (error) {
      options.report?.(project + " の既定の枝を確認できません: " + errorMessage(error as Error));
    }
    resumeDeliveries(dir, project, views(dir, project).list, env);
    reportAndClose(dir, project, config, env);
    startVerifies(dir, env, project, config, views(dir, project).list);
    await interruptCoordinator(dir, project, env);
    recordClosed(dir, env, project, config);
    const latest = views(dir, project);
    const interrupted =
      latest.events.findLast((e) => e.kind === "turn.finished" && e.thread === COORD)?.status ===
      "interrupted";
    const compacted =
      !interrupted && canStart() && (await compactStep(dir, env, project, config, latest.list));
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
  const controller = new AbortController();
  let stop = false;
  const onSignal = (): void => {
    if (!stop) report("止める（動いている巡回が終わるまで待つ。エージェントは止めない）");
    stop = true;
    controller.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  // Returned from the loop and completed in finally, once the runtime record is released.
  const result: { woke: number; relaunch?: true } = { woke: 0 };
  let stopped: (() => boolean) | undefined;
  try {
    if (!options.once) stopped = registerRuntime(dir, "hub", env);
    const first = options.project === undefined ? listProjects(dir) : [options.project];
    const scope =
      options.project === undefined ? `全プロジェクト ${first.length} 件` : options.project;
    report(
      options.once
        ? `一巡する（対象: ${scope}）`
        : `動き始めた（対象: ${scope}、${pollMs / 1000} 秒ごとに巡回、同時に動かすエージェントは ${options.maxConcurrent} まで）。状態が変わるたびにここへ書く。Ctrl-C で止まる`,
    );
    if (first.length === 0)
      report(
        "プロジェクトがまだない。casm project init <name> --cwd <repo> で作れば次の巡回で拾う",
      );
    for (const project of first) tell(project);
    for (;;) {
      const projects = options.project === undefined ? listProjects(dir) : [options.project];
      for (const project of projects) {
        if (stop) break;
        try {
          result.woke += await sweep(dir, env, project, options, () => stop);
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
        await delay(pollMs, undefined, { signal: controller.signal });
      } catch (error) {
        if (!stop) throw error;
      }
      if (stop) {
        report(`止まった（起こしたエージェント ${result.woke} 回）`);
        return result;
      }
    }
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
