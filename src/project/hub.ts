import { dependencyIndex } from "./derive.ts";
import { cleanCaptures } from "./capture-retention.ts";
import { cleanStaging } from "./files.ts";
import { queueIndex } from "./queue-state.ts";
import { randomUUID } from "node:crypto";
import {
  reserveInterrupt,
  claimDelivery,
  finishClaim,
  reconcileLaunches,
  sentRelays,
} from "./queue-control.ts";
import { approvedDelivery, preparationWait } from "./delivery-state.ts";
import { unchangedWorktree, waitingAfter } from "./handoff.ts";
// casm project: the hub. A deterministic loop, not an agent: it opens requested threads, reports
// finished turns to the coordinator, and wakes threads that have undelivered events with one
// resume each. The ledger reserves each prompt before launch so a restarted hub can reconcile
// the session and turn before deciding whether to deliver its seqs again.
import { setTimeout as delay } from "node:timers/promises";
import { stamped } from "../progress.ts";
import { sanitize } from "./protocol.ts";
import { STATE_LABELS, threadDisplay } from "./thread-state.ts";
import {
  activeSlots,
  deliveryBatch,
  limits,
  priorityOf,
  schedule,
  selectSlot,
  type Priority,
  type Limits,
  type Slot,
} from "./scheduler.ts";
import type { ThreadState } from "./types.ts";
import { registerRuntime } from "./runtime.ts";
import { milliseconds } from "../proc.ts";
import { cancel, resume } from "../run.ts";
import { acquireLock, acquireKeyedLock, keyedLockHeld, failure, errorMessage } from "../state.ts";
import type { Failure, SessionRecord } from "../state.ts";
import { bodyAfter, wakeBody, withoutRelays } from "./body.ts";
import { compactStep, compacting, overThreshold } from "./compact.ts";
import {
  deliverySummary,
  digest,
  processRequests,
  renewCoordinator,
  runsAsConfigured,
} from "./coordinator.ts";
import {
  unhandledRequests,
  verifyCandidate,
  waitingDependencies,
  wakeDecision,
  wakeHistory,
} from "./diagnostics.ts";
import {
  isThreadRequest,
  cardsOf,
  confirmedAnswers,
  deriveAll,
  deriveThread,
  isBlocking,
  isOpen,
  reviewReport,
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
import { recoverDeferredMemory } from "./ingest.ts";
import { record as recordOutcome } from "./route.ts";
import { failedTurnProblem, newThread, recordLookup, startWaiting } from "./thread.ts";
import { sshWatcher } from "./ssh-watch.ts";
import type { SshGate } from "./ssh-watch.ts";
import { isSshLocked, observeCheckout, resumeLocationProblem } from "./git.ts";
import { observedDelivery, resumeDeliveries } from "./delivery.ts";
import { reviewEvents, reviewHook, returned } from "./review-hook.ts";
import { coordinationCheck } from "./coordination.ts";
import { stallSignals } from "./stall.ts";
import { replyReminders } from "./unanswered.ts";
import { missingRelays } from "./relay.ts";
import { advanceRelease } from "./release.ts";
import { startPreviews } from "./preview.ts";
import { watchCi } from "./ci.ts";
import { retryAsked, retryCleared, startVerifies, verifyConfig, verifyOf } from "./verify.ts";
import { collectClaims, retractStale, steerRunning } from "./steer.ts";

export type HubOptions = Limits & {
  project?: string;
  once: boolean;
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
  const card = view.cards.find(isBlocking);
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
      ...(state === "blocked" && !card && { displayState: threadDisplay(view).state }),
      ...(state === "blocked" && !card && view.readNotice && { readNotice: view.readNotice }),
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

// A thread that declared review_ready in this session and has only finished turns since without a
// new declaration (for example a turn that just took a later message) still stands on that report.
function readyAgain(events: Event[], view: ThreadView): boolean {
  if (view.state !== "idle" || view.turns === 0) return false;
  const mine = events.filter((e) => e.thread === view.thread && e.casmId === view.casmId);
  const last = mine.findLast((e) => e.kind === "turn.finished");
  const declared = mine.findLast((e) => e.kind === "state");
  return (
    last?.status === "done" &&
    last.turn === view.turns &&
    declared?.state === "review_ready" &&
    !mine.some((e) => e.kind === "turn.finished" && e.seq > declared.seq && e.status !== "done")
  );
}

// A read request this session sent to the coordinator that no grant, denial, revocation or
// withdrawal has answered yet.
function waitingRead(events: Event[], view: ThreadView): boolean {
  const withdrawn = queueIndex(events).withdrawn;
  return events.some(
    (request) =>
      request.kind === "message" &&
      request.readAction === "request" &&
      request.thread === COORD &&
      request.from === view.thread &&
      request.casmId === view.casmId &&
      !withdrawn.has(request.seq) &&
      !events.some(
        (d) =>
          d.thread === view.thread &&
          d.readAction !== undefined &&
          (d.readRequest === request.seq ||
            (d.readAction === "revoke" && d.seq > request.seq && d.readPath === request.readPath)),
      ),
  );
}

// What the ledger alone must show before an unchanged branch closes on its report. Checked again
// under the project lock, so a hold or approval written in between keeps the thread open.
// Only reviews and research close this way. Other kinds of work, and threads whose request names
// no kind (started by a person or before kinds were recorded), keep the delivery approval: an
// empty branch there may mean the work was not done.
// Not here: a hold, an approved delivery, a running verify, a read request still waiting for the
// coordinator, or research while another thread waits on it with after (that one may expect code).
// Open cards and undelivered input stop automaticClose.
function closesUnchanged(events: Event[], view: ThreadView): boolean {
  if (view.thread === COORD || !view.casmId) return false;
  if (view.state !== "review_ready" && !readyAgain(events, view)) return false;
  const created = events.find((e) => e.kind === "thread.created" && e.thread === view.thread);
  if (created?.mode !== "worktree" || view.handedTo || view.closedFailed) return false;
  if (approvedDelivery(events, view.thread) || view.deliveryHold) return false;
  if (verifyOf(events, view.thread)?.state === "running" || waitingRead(events, view)) return false;
  const request =
    typeof created.requestSeq === "number"
      ? events.find((e) => e.seq === created.requestSeq && isThreadRequest(e))
      : undefined;
  if (request?.workKind === "review") return true;
  return request?.workKind === "research" && !waitingAfter(events, view.thread);
}

// Worktree threads that reported without changing their branch: nothing is left to deliver, so
// their report is the whole result and they close on it without a delivery approval.
function unchangedThreads(
  dir: string,
  events: Event[],
  list: ThreadView[],
  ssh?: SshGate,
): Set<string> {
  const found = new Set<string>();
  for (const view of list) {
    if (ssh?.blocked(view.thread) || !closesUnchanged(events, view)) continue;
    const record = recordLookup(dir)(view.casmId!);
    const tree = record?.worktree;
    // Skip the git checks for a branch whose record already shows its own commits.
    if (!record || record.reason === "interrupted" || !tree || tree.removed) continue;
    if (tree.head !== tree.base || tree.commits !== 0) continue;
    if (unchangedWorktree(record)) found.add(view.thread);
  }
  return found;
}

// A speculative preview can expand a conflict and wake both recipients, so manual delivery
// prepares only once the review passed. A report flagged by the review is released by a retry
// that passed for the failure it rests on. Never delay an approved or ongoing delivery.
export function deliveryCandidate(view: ThreadView, events: Event[], config: ProjectConfig) {
  if (
    view.state !== "review_ready" ||
    view.delivery?.stage !== "review" ||
    config.delivery?.mode === "auto" ||
    approvedDelivery(events, view.thread) ||
    preparationWait(events, view.thread)
  )
    return true;
  const report = reviewReport(events, view);
  return report !== undefined && (!report.reviewIssue || retryCleared(events, view, report));
}

function reportAndClose(
  list: ThreadView[],
  dir: string,
  project: string,
  config: ProjectConfig,
  env: NodeJS.ProcessEnv,
  ssh?: SshGate,
  unchanged: Set<string> = new Set(),
): void {
  // Use only turns seen by startVerifies. Newly finished turns wait for the next sweep.
  const initialEvents = readEvents(dir, project);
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
      candidate.closedFailed ||
      candidate.handedTo ||
      reportedDone.has(candidate.thread) ||
      ["working", "waiting"].includes(candidate.state)
    )
      continue;
    const snapshot = candidate.casmId ? recordLookup(dir)(candidate.casmId) : null;
    const observed =
      candidate.state !== "done" &&
      candidate.casmId &&
      !ssh?.blocked(candidate.thread) &&
      !approvedDelivery(initialEvents, candidate.thread)
        ? unchanged.has(candidate.thread) && snapshot?.worktree
          ? {
              kind: "thread.closed",
              origin: "hub" as const,
              thread: candidate.thread,
              auto: true,
              unchanged: true,
              head: snapshot.worktree.head,
            }
          : observedDelivery(snapshot, config.release ?? config.defaultBranch, env, ssh)
        : null;
    const decision =
      candidate.state === "review_ready" && !observed && !reviewReport(initialEvents, candidate)
        ? reviewHook(
            dir,
            project,
            config,
            initialEvents,
            candidate,
            snapshot?.worktree ?? null,
            env,
            ssh,
          )
        : null;
    const finalize = (events: Event[]): NewEvent[] => {
      const lookup = recordLookup(dir);
      const view = deriveThread(events, candidate.thread, lookup);
      const out = REPORTED.has(view.state) && view.state !== "done" ? reports(events, view) : [];
      let closed: NewEvent | undefined = events.find(
        (e) => e.kind === "thread.closed" && e.thread === view.thread,
      );
      if (!closed) {
        const record = view.casmId ? lookup(view.casmId) : null;
        if (view.state === "review_ready" && out.length && !observed) {
          if (
            !decision ||
            candidate.casmId !== view.casmId ||
            candidate.handle !== view.handle ||
            candidate.turns !== view.turns ||
            candidate.targetRef !== view.targetRef ||
            snapshot?.worktree?.head !== record?.worktree?.head ||
            verifyOf(initialEvents, view.thread)?.seq !== verifyOf(events, view.thread)?.seq ||
            approvedDelivery(initialEvents, view.thread)?.seq !==
              approvedDelivery(events, view.thread)?.seq ||
            returned(events, view)
          )
            return [];
          const next = reviewEvents(decision, out[0]!, events, view, config, record, env);
          if (decision.kind !== "pass") return next;
          out[0] = next[0]!;
        }
        if (
          view.state === "review_ready" &&
          verifyConfig(config) &&
          record?.worktree &&
          observed?.unchanged !== true
        ) {
          const result = verifyOf(events, view.thread);
          if (result?.state !== "passed" || result.commit !== record.worktree.head) return out;
        }
        const unchanged = observed?.unchanged === true;
        const auto =
          unchanged && !closesUnchanged(events, view)
            ? null
            : automaticClose(view, record, observed);
        if (!auto) return out;
        // A thread back at idle after its report needs only the done report.
        if (!REPORTED.has(view.state) && !unchanged) out.push(...reports(events, view));
        out.push(auto);
        closed = auto;
      }
      // A coordinator closure is delivered directly, never as a successful completion.
      if (closed.from === COORD) return [];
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
    };
    let release;
    if (decision?.kind === "return" && decision.conflict && candidate.handle) {
      try {
        release = acquireLock(dir, candidate.handle, true);
      } catch (error) {
        if ((error as Failure).lock) continue;
        throw error;
      }
    }
    try {
      appendEvents(dir, project, finalize);
    } finally {
      release?.();
    }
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

type Job = {
  project: string;
  priority: Priority;
  at: string;
  interrupt?: boolean;
  run: (slot: Slot) => Promise<"started" | "woke" | null>;
};

function queueWakes(
  dir: string,
  env: NodeJS.ProcessEnv,
  project: string,
  config: ProjectConfig,
  jobs: Job[],
  { events, list }: ReturnType<typeof views>,
): void {
  const compact = compacting(events) !== null;
  for (const view of list) {
    const decision = wakeDecision(view, compact, config.autonomy.coordinatorTurns, events);
    if (decision !== "ready" && decision !== "pause") continue;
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
    jobs.push({
      project,
      priority: priorityOf(view.thread, pending),
      at: pending[0]!.at,
      interrupt: pending.some((e) => e.interrupt === true),
      // Notices ride along without changing the priority, age or attachment budget of a wake.
      run: (slot) => wake(dir, env, project, config, view, pending.concat(view.notices ?? []), slot),
    });
  }
}

async function wake(
  dir: string,
  env: NodeJS.ProcessEnv,
  project: string,
  config: ProjectConfig,
  view: ThreadView,
  pending: Event[],
  slot: Slot,
): Promise<"woke" | null> {
  const { events, list } = views(dir, project);
  const current = list.find((v) => v.thread === view.thread);
  if (
    !current ||
    wakeDecision(current, compacting(events) !== null, config.autonomy.coordinatorTurns, events) !==
      "ready"
  )
    return null;
  const known = visible(events);
  const cards = cardsOf(known);
  // Answers that confirm the recommendation ride along; they never wake a thread by themselves.
  const batch = [...pending, ...confirmedAnswers(known, view.thread, cards)];
  const byThread = new Map(list.map((v) => [v.thread, v]));
  const head = memoryHead(dir, project, view.thread === COORD ? "coordinator" : "thread");
  const recovering = view.thread === COORD && view.state === "failed";
  const previous = view.casmId ? recordLookup(dir)(view.casmId) : null;
  const interrupted = previous?.reason === "interrupted" && !recovering;
  const coordPrevious = view.thread === COORD ? previous : null;
  // A replacement session also needs the complete previous prompt, including handoff or a direct brief.
  const renewing = interrupted && coordPrevious !== null && coordPrevious.nativeId === null;
  // The person switched the coordinator's agent, model or effort (setCoordinator): this wake
  // starts a session on the new choice with the ledger digest instead of resuming the old one.
  const switching =
    coordPrevious !== null && !renewing && !recovering && !runsAsConfigured(coordPrevious, config);
  const replayed = renewing
    ? new Set(
        events
          .filter(
            (e) =>
              e.kind === "delivered" && e.casmId === coordPrevious!.casmId && e.turn === view.turns,
          )
          .flatMap((e) => e.seqs as number[]),
      )
    : null;
  const summary = recovering
    ? digest(dir, project, "failed")
    : switching
      ? digest(dir, project, "調整役の切り替え")
      : null;
  // A replayed prompt keeps the floor its interrupted turn had.
  const replayedTaint =
    renewing &&
    events.findLast((e) => e.kind === "turn.finished" && e.casmId === coordPrevious!.casmId)
      ?.tainted === true;
  const body = wakeBody(
    project,
    view.thread,
    // Where an answer stands can change while the turn was stopped, under the same notice or a newer
    // one, so the replayed prompt leaves its notices to this body or, past its limit, a later one.
    replayed ? batch.filter((e) => e.kind === "card.relayed" || !replayed.has(e.seq)) : batch,
    cards,
    byThread,
    events,
    recovering
      ? summary!.text
      : view.thread === COORD
        ? [deliverySummary(dir, project), head].filter(Boolean).join("\n\n")
        : head,
    null, // Reports now arrive with the result. Do not announce a future check.
    interrupted,
  );
  const workerEnv =
    body.tainted || summary?.tainted || replayedTaint || (view.thread !== COORD && view.tainted)
      ? { ...env, CASM_PROJECT_TAINTED: "1" }
      : env;
  const fresh = recovering || renewing || switching || view.casmId === null;
  const casmId = fresh ? randomUUID() : view.casmId!;
  const { text: prompt, relays } = renewing
    ? bodyAfter(
        withoutRelays(
          coordPrevious!.prompt,
          sentRelays(events, coordPrevious!.casmId, coordPrevious!.prompt),
        ),
        body,
      )
    : switching
      ? bodyAfter(summary!.text, body)
      : body;
  const claim = claimDelivery(dir, project, view, batch, {
    casmId,
    turn: fresh ? 1 : (previous?.turns.length ?? view.turns) + 1,
    prompt,
    relays,
    ...(slot === "human" && { slot }),
  });
  if (!claim) return null;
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
        pending
          .filter((e) => e.kind === "preview.finished" && e.origin === "hub" && e.thread === view.thread)
          .flatMap((e) => e.attachments ?? []),
      );
    }
    append(dir, project, finishClaim(claim, true));
    return "woke";
  } catch (error) {
    reconcileLaunches(dir, project);
    const failed = error as Failure;
    if (failed.exitCode === 4 || recovering) return null;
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
    else append(dir, project, { kind: "wake.failed", origin: "hub", thread: view.thread, reason });
    return null;
  }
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

async function prepare(
  jobs: Job[],
  dir: string,
  env: NodeJS.ProcessEnv,
  project: string,
  options: HubOptions,
  stopping = () => false,
  ssh?: SshGate,
): Promise<(() => void) | undefined> {
  const release = acquireKeyedLock(dir, `sweep:${project}`);
  try {
    const config = requireActiveProject(dir, project);
    const sweepKey = dir + "/" + project;
    if ((stagingSweep.get(sweepKey) ?? 0) <= Date.now()) {
      cleanStaging(dir, project);
      try {
        cleanCaptures(dir, project);
      } catch (error) {
        options.report?.(project + " の撮影画像の片付けに失敗: " + errorMessage(error as Error));
      }
      stagingSweep.set(sweepKey, Date.now() + 60 * 60 * 1000);
    }
    reconcileLaunches(dir, project);
    const graceMs = milliseconds(env, "CASM_HUB_GRACE_MS", 60_000);
    const beforeRecovery = views(dir, project);
    failOrphans(dir, project, beforeRecovery.list, graceMs);
    recoverDeferredMemory(dir, project, beforeRecovery.events);
    processProposals(dir, project);
    // Scan every gate before allocating capacity. Recheck policy and dependencies
    // when the candidate actually gets a turn, including the autonomous spawn limit.
    const collect = (event: Event) => {
      jobs.push({
        project,
        priority: "work",
        at: event.at,
        run: async () => {
          const canStart = () =>
            !stopping() && selectSlot(activeSlots(dir, limits(options)).slots, "work") !== null;
          if (isThreadRequest(event)) {
            const count = await processRequests(
              dir,
              env,
              project,
              requireActiveProject(dir, project),
              canStart,
              ssh,
              event.seq,
            );
            return count ? "started" : null;
          }
          await startWaiting(dir, env, project, canStart, ssh, event.thread);
          return recordLookup(dir)(String(event.casmId)) ? "started" : null;
        },
      });
      return false;
    };
    const snapshot = views(dir, project);
    const byThread = dependencyIndex(snapshot.list);
    const startable = snapshot.list.some((view) => {
      if (view.state !== "waiting") return false;
      const deps = waitingDependencies(view, byThread);
      return deps.length === 0 || deps.some((dep) => dep.state === "failed");
    });
    if (startable) await startWaiting(dir, env, project, collect, ssh);
    if (stopping()) return;
    const requestEvents = visible(startable ? readEvents(dir, project) : snapshot.events);
    if (unhandledRequests(requestEvents).some((request) => request.cardId === null))
      await processRequests(dir, env, project, config, collect, ssh);
    if (stopping()) return;
    // Fold hook receipts before delivery eligibility and before waking a later turn.
    collectClaims(dir, project);
    retractStale(dir, project, recordLookup(dir));
    limitSends(dir, project, config);
    const delivery = views(dir, project);
    const candidates = delivery.list.filter((view) =>
      deliveryCandidate(view, delivery.events, config),
    );
    resumeDeliveries(dir, project, candidates, env, ssh);
    const review = views(dir, project);
    const unchanged = unchangedThreads(dir, review.events, review.list, ssh);
    startVerifies(
      dir,
      env,
      project,
      config,
      review.list.filter(
        (view) =>
          !unchanged.has(view.thread) &&
          (verifyCandidate(view, review.events) || retryAsked(view, review.events)),
      ),
    );
    if (config.release && !ssh?.blocked("release")) {
      try {
        advanceRelease(dir, project, env);
      } catch (error) {
        if (isSshLocked(error)) ssh?.wait("release", error);
        else options.report?.(project + " 公開検査: " + errorMessage(error as Error));
      }
    }
    try {
      startPreviews(dir, env, project, review.events);
    } catch (error) {
      // A preview queue error must not strand delivery reports or other workers.
      options.report?.(project + " 途中検査: " + errorMessage(error as Error));
    }
    reportAndClose(review.list, dir, project, config, env, ssh, unchanged);
    await interruptCoordinator(dir, project, env);
    {
      const running = views(dir, project);
      await steerRunning(dir, env, project, running.list, running.events, recordLookup(dir));
    }
    recordClosed(dir, env, project, config);
    appendEvents(dir, project, (events) => [
      ...missingRelays(events, recordLookup(dir)),
      ...replyReminders(events),
    ]);
    let latest = views(dir, project);
    const check = coordinationCheck(latest.events, latest.list);
    if (check) {
      // If anything advanced while acquiring the lock, reconsider on the next sweep.
      appendEvents(dir, project, (events) =>
        events.at(-1)?.seq === latest.events.at(-1)?.seq ? [check] : [],
      );
      latest = views(dir, project);
    }
    const stalls = stallSignals(latest.events, latest.list);
    if (stalls.length) {
      appendEvents(dir, project, (events) =>
        events.at(-1)?.seq === latest.events.at(-1)?.seq ? stalls : [],
      );
      latest = views(dir, project);
    }
    const interrupted =
      latest.events.findLast((e) => e.kind === "turn.finished" && e.thread === COORD)?.status ===
      "interrupted";
    const coord = latest.list.find((v) => v.thread === COORD);
    if (
      !interrupted &&
      coord &&
      coord.state !== "working" &&
      coord.state !== "failed" &&
      !coord.undelivered.some((e) => e.interrupt === true) &&
      (compacting(latest.events) || overThreshold(latest.events, coord, config))
    )
      jobs.push({
        project,
        priority: "coordinator",
        at: coord.createdAt ?? new Date(0).toISOString(),
        run: async () =>
          (await compactStep(dir, env, project, config, views(dir, project).list)) ? "woke" : null,
      });
    queueWakes(dir, env, project, config, jobs, latest);
    // Background checkout observation comes after actual requests, so an SSH
    // wait is registered against the operation that needs the key first.
    return () => {
      try {
        if (!ssh?.blocked("checkout"))
          observeCheckout(config.repo, config.release ?? config.defaultBranch, env);
      } catch (error) {
        if (isSshLocked(error)) ssh?.wait("checkout", error);
        options.report?.(project + " のデフォルトブランチを確認できません: " + errorMessage(error as Error));
      }
      try {
        watchCi(dir, env, project, requireActiveProject(dir, project), options.report);
      } catch (error) {
        options.report?.(project + " の CI の確認に失敗: " + errorMessage(error as Error));
      }
    };
  } finally {
    release();
  }
}

async function dispatch(
  dir: string,
  options: HubOptions,
  jobs: Job[],
  last: Map<Priority, string>,
  stopping: () => boolean,
) {
  if (!jobs.length || stopping()) return 0;
  let woke = 0;
  const completed = new Set<string>();
  const failed = new Set<string>();
  const capacity = limits(options);
  let active = activeSlots(dir, capacity);
  for (const job of schedule(jobs, last)) {
    if (stopping()) break;
    const { project, priority } = job;
    if (
      failed.has(project) ||
      (priority === "coordinator" && (completed.has(project) || active.coordinators.has(project)))
    )
      continue;
    const slot = selectSlot(active.slots, priority);
    if (!slot) continue;
    try {
      const release = acquireKeyedLock(dir, `sweep:${project}`);
      try {
        requireActiveProject(dir, project);
        const result = await job.run(slot);
        if (result) {
          last.set(priority, project);
          if (priority === "coordinator") completed.add(project);
          if (result === "woke") woke++;
        }
      } finally {
        release();
      }
    } catch (error) {
      if (options.project !== undefined) throw error;
      failed.add(project);
      options.report?.(project + ": " + errorMessage(error as Error));
    }
    active = activeSlots(dir, capacity);
  }
  return woke;
}

export async function sweep(
  dir: string,
  env: NodeJS.ProcessEnv,
  project: string,
  options: HubOptions,
  stopping = () => false,
  ssh?: SshGate,
) {
  const jobs: Job[] = [];
  const observe = await prepare(jobs, dir, env, project, options, stopping, ssh);
  const woke = await dispatch(dir, { ...options, project }, jobs, new Map(), stopping);
  if (!stopping()) observe?.();
  return woke;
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
    if (!options.once) stopped = registerRuntime(dir, "hub", env, limits(options));
    const first = options.project === undefined ? listProjects(dir) : [options.project];
    const scope =
      options.project === undefined ? `全プロジェクト ${first.length} 件` : options.project;
    report(
      options.once
        ? `一巡する（対象: ${scope}）`
        : `動き始めた（対象: ${scope}、${pollMs / 1000} 秒ごとに巡回、作業枠 ${options.maxConcurrent}、人の再開枠 ${limits(options).maxHuman}、調整役枠 ${limits(options).maxCoordinators}）。状態が変わるたびにここへ書く。Ctrl-C で止まる`,
    );
    if (first.length === 0)
      report(
        "プロジェクトがまだない。casm project init <name> --cwd <repo> で作れば次の巡回で拾う",
      );
    for (const project of first) tell(project);
    const last = new Map<Priority, string>();
    for (;;) {
      const jobs: Job[] = [];
      const observations: (() => void)[] = [];
      watcher?.check();
      const projects = options.project === undefined ? listProjects(dir) : [options.project];
      for (const project of projects) {
        if (stop) break;
        try {
          const candidates: Job[] = [];
          const observe = await prepare(
            candidates,
            dir,
            env,
            project,
            options,
            () => stop,
            watcher?.project(project),
          );
          if (observe) observations.push(observe);
          jobs.push(...candidates);
        } catch (error) {
          if (options.project !== undefined) throw error;
          report(`${project}: ${errorMessage(error as Error)}`);
        }
      }
      result.woke += await dispatch(dir, { ...options, report }, jobs, last, () => stop);
      for (const observe of observations) if (!stop) observe();
      for (const project of projects) tell(project);
      if (options.once || stop) {
        report(`${stop ? "止まった" : "一巡した"}（起動・再開したエージェント ${result.woke} 回）`);
        return result;
      }
      try {
        await delay(pollMs, undefined, { signal: sleeper.signal });
      } catch (error) {
        if (!sleeper.signal.aborted) throw error;
      }
      sleeper = new AbortController();
      if (stop) {
        report(`止まった（起動・再開したエージェント ${result.woke} 回）`);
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
        report("新しいコードで起動し直すために終わる（サービス管理が再起動する）");
      }
    }
  }
}
