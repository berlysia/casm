// casm project: the hub. A deterministic loop, not an agent: it opens requested threads, reports
// finished turns to the coordinator, and wakes threads that have undelivered events with one
// resume each. Delivery is at least once: a crash between the resume and its "delivered" record
// delivers the same seqs again, which the body's [seq N] markers let the reader see.
import { milliseconds, sleep } from "../proc.ts";
import { resume } from "../run.ts";
import { acquireKeyedLock, errorMessage } from "../state.ts";
import type { Failure } from "../state.ts";
import { wakeBody } from "./body.ts";
import { compactStep, compacting } from "./compact.ts";
import { processRequests } from "./coordinator.ts";
import { cardsOf, deriveAll, isHumanInput, isOpen, isPersonMessage, visible } from "./derive.ts";
import type { ThreadView } from "./derive.ts";
import { append, appendEvents, COORD, listProjects, readConfig, readEvents } from "./store.ts";
import type { Event, ProjectConfig } from "./store.ts";
import { memoryHead, processProposals } from "./memory.ts";
import { record as recordOutcome } from "./route.ts";
import { newThread, recordLookup, startWaiting } from "./thread.ts";
import { startVerifies, verifyConfig } from "./verify.ts";

export type HubOptions = { project?: string; once: boolean; maxConcurrent: number };
const COORD_FAILURE_LIMIT = 3;
const REPORTED: ReadonlySet<string> = new Set(["blocked", "review_ready", "failed", "paused"]);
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
function report(dir: string, project: string, list: ThreadView[]): void {
  for (const view of list) {
    if (view.thread === COORD || !REPORTED.has(view.state)) continue;
    const card = view.cards.find(isOpen);
    appendEvents(dir, project, (events) =>
      events.some(
        (e) =>
          e.kind === "report" &&
          e.about === view.thread &&
          e.casmId === view.casmId &&
          e.turn === view.turns &&
          e.state === view.state,
      )
        ? []
        : [
            {
              kind: "report",
              origin: "hub",
              thread: COORD,
              about: view.thread,
              state: view.state,
              casmId: view.casmId,
              turn: view.turns,
              ...(card === undefined ? {} : { card: card.card }),
            },
          ],
    );
  }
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

async function wake(
  dir: string,
  env: NodeJS.ProcessEnv,
  project: string,
  config: ProjectConfig,
  options: HubOptions,
): Promise<number> {
  const { events, list } = views(dir, project);
  const cards = cardsOf(visible(events));
  const byThread = new Map(list.map((view) => [view.thread, view]));
  let running = list.filter((view) => view.state === "working").length;
  let woke = 0;
  const candidates = list
    .filter((view) => view.undelivered.length > 0)
    .filter((view) => !["working", "waiting", "paused", "done", "failed"].includes(view.state))
    .toSorted((a, b) => a.undelivered[0]!.seq - b.undelivered[0]!.seq);
  const head = memoryHead(dir, project);
  const compactInProgress = compacting(events) !== null;
  for (const view of candidates) {
    if (running >= options.maxConcurrent) break;
    const pending = view.undelivered;
    const human = pending.some(isHumanInput);
    if (
      view.thread !== COORD &&
      !human &&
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
      if (compactInProgress) continue;
      if (view.casmId === null && !pending.some(isPersonMessage)) continue;
      if (!human && view.autonomousWakes >= config.autonomy.coordinatorTurns) {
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
    const check = verifyConfig(config);
    const body = wakeBody(
      project,
      view.thread,
      pending,
      cards,
      byThread,
      events,
      head,
      check === null ? null : check.command.join(" "),
    );
    const workerEnv = body.tainted ? { ...env, CASM_PROJECT_TAINTED: "1" } : env;
    const seqs = pending.map((event) => event.seq);
    try {
      if (view.thread === COORD && view.casmId === null) {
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
      running += 1;
      woke += 1;
    } catch (error) {
      const failed = error as Failure;
      if (failed.exitCode === 4) continue;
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
): Promise<number> {
  const config = readConfig(dir, project);
  const graceMs = milliseconds(env, "CASM_HUB_GRACE_MS", 60_000);
  failOrphans(dir, project, views(dir, project).list, graceMs);
  processProposals(dir, project);
  await startWaiting(dir, env, project);
  await processRequests(dir, env, project, config);
  limitSends(dir, project, config, readEvents(dir, project));
  report(dir, project, views(dir, project).list);
  startVerifies(dir, env, project, config, views(dir, project).list);
  recordClosed(dir, env, project, config);
  const compacted = await compactStep(dir, env, project, config, views(dir, project).list);
  return (compacted ? 1 : 0) + (await wake(dir, env, project, config, options));
}

export async function runHub(
  dir: string,
  env: NodeJS.ProcessEnv,
  options: HubOptions,
): Promise<{ woke: number }> {
  const release = acquireKeyedLock(dir, "casm-hub", { attempts: 1 });
  const pollMs = milliseconds(env, "CASM_HUB_POLL_MS", 2000);
  let stop = false;
  const onSignal = (): void => {
    stop = true;
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  let woke = 0;
  try {
    for (;;) {
      const projects = options.project === undefined ? listProjects(dir) : [options.project];
      for (const project of projects) {
        try {
          woke += await sweep(dir, env, project, options);
        } catch (error) {
          if (options.project !== undefined) throw error;
          process.stderr.write(`casm hub: ${project}: ${errorMessage(error as Error)}\n`);
        }
      }
      if (options.once || stop) return { woke };
      await sleep(pollMs);
      if (stop) return { woke };
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    release();
  }
}
