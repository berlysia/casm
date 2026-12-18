import { pendingDiscard } from "./discard-state.ts";
// casm project: thread and card state, derived from the ledger and each thread's casm record.
// Nothing here writes; the hub and the CLI act on what this returns.
import {
  holdLabel,
  pendingSummary,
  resolveWait,
  readNotice,
  threadDisplay,
  turnRejection,
} from "./thread-state.ts";
import { isNotice } from "./message-source.ts";
import { staleResolution, suspended } from "./resolution.ts";
import { independentReview, independentReviewLabel } from "./independent-review.ts";
import {
  pendingRetry,
  verifyConfig,
  verifyConfigInvalid,
  VERIFY_CONFIG_INVALID,
  verifyKey,
  verifyOf,
  verifyWaitOf,
} from "./verify.ts";
import { queueIndex } from "./queue-state.ts";
import {
  approvedDelivery,
  deliveryState,
  reviewChains,
  clearedDeliveryBlock,
  pendingInputReason,
} from "./delivery-state.ts";
import { createHash } from "node:crypto";
import { filesOf, resolutionShots } from "./files.ts";
import { directTaintReason, directTaints, taintClearedOf, taintMarkSeq } from "./taint-basis.ts";
import type { SessionRecord } from "../state.ts";
import { autoAuthorized, COORD, LEDGER_VERSION, policyOf } from "./store.ts";
import type { AutonomyPolicy, ProjectConfig, VerifyConfig } from "./store.ts";
import type {
  Card,
  Decision,
  DecisionsResponse,
  DeliveryAutomation,
  Event,
  Option,
  Resolution,
  ThreadState,
  ThreadView,
} from "./types.ts";
import { MISSING_UI_IMAGE_REASONS } from "./types.ts";

export type { Card, Option, ThreadState, ThreadView } from "./types.ts";

// A card still waiting for the person: not answered, and its thread has not moved past it.
export function isOpen(card: Card): boolean {
  return card.answered === null && card.withdrawn === null;
}
// An open card the thread waits on. A card it went on past with the recommended option stays
// open for the person to overturn, but holds nothing up.
export function isBlocking(card: Card): boolean {
  return isOpen(card) && !card.proceeding;
}
// An answer that only confirms what the thread already went on with has nothing to tell it.
// Words the person wrote always have something to tell, even beside the recommended option.
export function confirmsProceeding(
  card: Card | undefined,
  option: unknown,
  text?: unknown,
): boolean {
  return (
    card?.proceeding === true &&
    option === (card.recommended ?? -1) + 1 &&
    (typeof text !== "string" || text === "")
  );
}
// Only a question a thread or the coordinator asked takes the person's own words; the hub's gates
// (start a thread, send to the cloud) are a plain yes or no.
export function takesText(card: Pick<Card, "origin">): boolean {
  return card.origin === "agent";
}
export type RecordLookup = (casmId: string) => SessionRecord | null;

export const KNOWN = new Set([
  "policy.changed",
  "verify.changed",
  "delivery.hold",
  "delivery.hold.refused",
  "taint.cleared",
  "delivery.publishing",
  "delivery.gate",
  "delivery.deferred",
  "project.archived",
  "project.unarchived",
  "thread.reviewed",
  "thread.sync",
  "resolution.check",
  "delivery.resolution",
  "verify.prioritize",
  "thread.created",
  "thread.deferred",
  "thread.started",
  "thread.base",
  "delivery.rechecked",
  "delivery.prepare",
  "thread.failed",
  "thread.handoff",
  "discard.proposed",
  "discard.approved",
  "discard.rejected",
  "discard.stopped",
  "thread.closed",
  "thread.unchanged",
  "delivery.approved",
  "delivery.audit",
  "delivery.progress",
  "thread.target",
  "coord.interrupt",
  "thread.interrupt",
  "thread.paused",
  "post",
  "progress",
  "ask",
  "state",
  "read.refused",
  "read.revoked",
  "protocol.rejected",
  "turn.finished",
  "message",
  "message.withdrawn",
  "message.rerouted",
  "message.promoted",
  "queue.claimed",
  "queue.released",
  "card.answered",
  "card.relayed",
  "card.withdrawn",
  "card.reminded",
  "delivered",
  "preview.requested",
  "preview.started",
  "preview.finished",
  "preview.waiting",
  "verify.started",
  "verify.finished",
  "verify.skipped",
  "verify.waiting",
  "verify.retry",
  "report",
  "reply",
  "thread.requested",
  "thread.refused",
  "review.images.skipped",
  "coordinator.failed",
  "coordinator.paused",
  "coordinator.renewed",
  "coordinator.configured",
  "coordination.check",
  "ci.status",
  "stall.signal",
  "ledger.lookup",
  "wake.failed",
  // Stage 2.
  "thread.linked",
  "thread.routed",
  "recorder.done",
  "recorder.failed",
  "memory.proposed",
  "memory.delete.requested",
  "memory.accepted",
  "memory.applied",
  "memory.deleted",
  "memory.rejected",
  "memory.lookup",
  "file.put",
  "capture.retired",
  "handoff",
  "compact.started",
]);
// Kinds this version writes but keeps out of the visible ledger: no input, state or timeline item.
// Checks that refuse records they cannot read accept these too (handoff.ts).
export const UNLISTED = new Set([
  // ingest.ts: only the resolved memory operation is visible.
  "memory.deferred",
  // body.ts HANDED: how far a waiting thread's brief quoted its dependencies' posts.
  "thread.handed",
  // capture-retention.ts: the person's setting for cleaning shelf images.
  "capture.retention",
  "read-path.changed",
]);
// Records of a kind or version this build cannot read.
export function unreadable(events: Event[]): Event[] {
  return events.filter(
    (event) =>
      !(event.v <= LEDGER_VERSION && (KNOWN.has(event.kind) || UNLISTED.has(event.kind))),
  );
}
// Wakes that only answer the coordinator's ledger.read, not counted per input from the person.
export const FREE_LOOKUP_WAKES = 3;
export function visible(events: Event[]): Event[] {
  return events.filter((event) => event.v <= LEDGER_VERSION && KNOWN.has(event.kind));
}
export function cardSha256(
  question: string,
  options: Option[],
  recommended: number | null,
): string {
  const canonical = JSON.stringify({
    question,
    options: options.map((option) => ({ label: option.label, consequence: option.consequence })),
    recommended,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}
export function cardsOf(events: Event[]): Map<string, Card> {
  const cards = new Map<string, Card>();
  const finished = new Map<string, Event>();
  const declared = new Map<string, Event>();
  const delivered = new Set<number>();
  const blocking = new Map<string, Event>();
  const askedIn = new Map<string, { casmId: unknown; turn: number }>();
  for (const event of events) {
    if (event.kind === "delivered" && Array.isArray(event.seqs))
      for (const seq of event.seqs) delivered.add(seq);
    if (event.thread && event.kind === "turn.finished") finished.set(event.thread, event);
    if (event.thread && event.kind === "state" && event.origin === "agent")
      declared.set(event.thread, event);
    if (event.kind === "ask") {
      const options = event.options as Option[];
      const question = event.question as string;
      const recommended = typeof event.recommended === "number" ? event.recommended : null;
      const irreversible = event.irreversible !== false;
      if (event.thread && event.origin === "agent" && (irreversible || recommended === null))
        blocking.set(event.thread, event);
      const batch = event.origin === "hub" && Array.isArray(event.spawnRequests);
      if (batch && typeof event.replaces === "string") {
        const previous = cards.get(event.replaces);
        if (previous?.spawnRequests && isOpen(previous)) previous.withdrawn = event.seq;
      }
      cards.set(`c-${event.seq}`, {
        ...(batch && { spawnRequests: event.spawnRequests as number[] }),
        card: `c-${event.seq}`,
        seq: event.seq,
        thread: event.thread!,
        question,
        options,
        recommended,
        cardSha256: cardSha256(question, options, recommended),
        origin: event.origin,
        about: typeof event.about === "number" ? event.about : null,
        tainted: event.tainted === true,
        irreversible,
        // The coordinator does not go on with a recommendation: every answer reaches it.
        proceeding:
          !irreversible &&
          event.origin === "agent" &&
          recommended !== null &&
          event.thread !== COORD,
        answered: null,
        withdrawn: null,
      });
      askedIn.set(`c-${event.seq}`, {
        casmId: event.casmId,
        turn: typeof event.turn === "number" ? event.turn : Number.POSITIVE_INFINITY,
      });
    } else if (event.kind === "memory.rejected" && typeof event.about === "number") {
      for (const card of cards.values())
        if (card.origin === "hub" && card.about === event.about && isOpen(card))
          card.withdrawn = event.seq;
    } else if (event.kind === "memory.applied" && typeof event.proposal === "number") {
      // Proposals no longer wait on the person; a card a former hub raised has nothing to decide.
      for (const card of cards.values())
        if (card.origin === "hub" && card.about === event.proposal && isOpen(card))
          card.withdrawn = event.seq;
    } else if (event.kind === "card.withdrawn") {
      // A worker's own question (the coordinator's or a thread's), taken back after its answer
      // came some other way. Whichever of answer and withdrawal comes first stands.
      const card = cards.get(event.card as string);
      if (
        card !== undefined &&
        card.thread === event.thread &&
        card.origin === "agent" &&
        isOpen(card)
      )
        card.withdrawn = event.seq;
    } else if (event.kind === "card.answered") {
      const card = cards.get(event.card as string);
      if (card !== undefined && card.answered === null)
        card.answered = {
          option: typeof event.option === "number" ? event.option : null,
          label: typeof event.label === "string" ? event.label : null,
          ...(typeof event.text === "string" && event.text !== "" && { text: event.text }),
          seq: event.seq,
          at: event.at,
        };
    } else if (
      event.kind === "state" &&
      event.origin === "agent" &&
      (event.state === "review_ready" || event.state === "failed")
    ) {
      // A thread that asked and then, in a later turn, went on (the answer reached it some other
      // way) has withdrawn its question; leaving it open would keep the thread "blocked" for
      // nothing. In the asking turn itself the question still stands.
      for (const card of cards.values()) {
        const asked = askedIn.get(card.card);
        if (
          card.thread !== event.thread ||
          card.origin !== "agent" ||
          card.proceeding ||
          card.answered !== null
        )
          continue;
        if (asked === undefined || asked.casmId !== event.casmId) continue;
        if (typeof event.turn === "number" && event.turn > asked.turn) card.withdrawn ??= event.seq;
      }
    }
  }
  // A reversible recommendation normally proceeds without a wake. A worker can instead
  // explicitly stop for an answer. Only the latest completed turn can still be waiting:
  // never replay an old confirmation when upgrading a project that has already moved on.
  for (const card of cards.values()) {
    if (!card.proceeding) continue;
    // A delivered confirmation stays human input even after the next turn finishes.
    if (
      card.answered &&
      delivered.has(card.answered.seq) &&
      confirmsProceeding(card, card.answered.option, card.answered.text)
    ) {
      card.proceeding = false;
      continue;
    }
    const ask = askedIn.get(card.card)!;
    const required = blocking.get(card.thread);
    if (required && required.casmId === ask.casmId && required.turn === ask.turn) continue;
    const turn = finished.get(card.thread);
    const state = declared.get(card.thread);
    if (
      turn?.status === "done" &&
      turn.casmId === ask.casmId &&
      turn.turn === ask.turn &&
      state?.state === "blocked" &&
      state.waitFor === "human" &&
      state.casmId === ask.casmId &&
      state.turn === ask.turn
    )
      card.proceeding = false;
  }
  return cards;
}
// The thread's current casm session: the last thread.created, or coordinator.renewed for coord.
export function currentSession(events: Event[], thread: string): Event | null {
  let current: Event | null = null;
  for (const event of events)
    if (
      event.thread === thread &&
      (event.kind === "thread.created" ||
        (event.kind === "coordinator.renewed" && thread === COORD))
    )
      current = event;
  return current;
}
export function isThreadRequest(event: Event) {
  return event.kind === "thread.requested" || event.kind === "message.rerouted";
}
export function threadIds(events: Event[]): string[] {
  const ids: string[] = [];
  for (const event of events)
    if (event.kind === "thread.created" && !ids.includes(event.thread!)) ids.push(event.thread!);
  return ids;
}
// Both kinds restart the wake budget. A proxy request is never proof of a human decision.
export function isPersonMessage(event: Event): boolean {
  return (
    event.kind === "message" &&
    (event.origin === "human" || (event.origin === "agent" && event.vouched === true))
  );
}
export function isHumanInput(event: Event): boolean {
  return (
    isPersonMessage(event) ||
    event.kind === "card.answered" ||
    (event.kind === "card.relayed" && event.direct === true)
  );
}
// The hub's stall signals for the coordinator (stall.ts). A start wakes it without counting
// toward the autonomy limit; an end only rides along with its next wake.
export const STALL_KIND = "stall.signal";
export function isStallSignal(event: Event): boolean {
  return event.kind === STALL_KIND && event.origin === "hub" && event.thread === COORD;
}
export function isStallEnd(event: Event): boolean {
  return isStallSignal(event) && event.phase === "end";
}
export function waitingForSync(view: ThreadView) {
  return (
    view.state === "blocked" &&
    (view.waitFor === "hub" || view.waitFor === "coordinator") &&
    !view.undelivered.length &&
    !view.cards.some(isOpen)
  );
}

export function reviewReport(events: Event[], view: ThreadView) {
  return events.findLast(
    (e) =>
      e.kind === "report" &&
      e.thread === COORD &&
      e.about === view.thread &&
      e.state === "review_ready" &&
      e.casmId === view.casmId &&
      e.turn === view.turns,
  );
}

// A thread that reported review_ready and then only answered messages, without a new state line
// and without moving its branch, still stands on that report. Such a turn derives as idle, so
// threads waiting on it through after would otherwise never start. Turns recorded before
// turn.finished carried the head cannot show the branch stayed put, so they do not count.
export function standsReady(events: Event[], view: ThreadView): boolean {
  if (view.state === "review_ready") return true;
  if (view.state !== "idle" || view.turns === 0 || view.casmId === null) return false;
  const mine = events.filter((e) => e.thread === view.thread && e.casmId === view.casmId);
  const declared = mine.findLast((e) => e.kind === "state");
  if (declared?.state !== "review_ready" || typeof declared.turn !== "number") return false;
  const finished = mine.filter((e) => e.kind === "turn.finished");
  const reported = finished.find((e) => e.turn === declared.turn);
  if (reported?.status !== "done" || !("head" in reported)) return false;
  const later = finished.filter((e) => (e.turn as number) > (declared.turn as number));
  return (
    later.length > 0 &&
    later.at(-1)!.turn === view.turns &&
    later.every((e) => e.status === "done" && "head" in e && e.head === reported.head)
  );
}

// A reroute keeps its after link, even when the source finishes without a branch to
// deliver. Decide at launch so already queued reroutes and later changes are covered.
export function waitsForDelivery(view: ThreadView, dep: ThreadView): boolean {
  return view.waitDelivery === true && !dep.unchanged?.report;
}

// Events delivered to a thread on waking: messages, card answers and (for coord) reports.
function deliverable(event: Event, thread: string, cards: Map<string, Card>): boolean {
  if (event.kind === "discard.rejected" || event.kind === "discard.stopped") return thread === COORD;
  if ((event.kind === "thread.closed" || event.kind === "thread.handoff") && event.from === COORD)
    return thread === COORD;
  if (
    event.kind === "protocol.rejected" &&
    (event.action === "thread.close" || event.feedback === true)
  )
    return thread === COORD && event.thread === COORD;
  if (
    event.kind === "coordination.check" ||
    event.kind === "ci.status" ||
    event.kind === "memory.rejected"
  )
    return thread === COORD && event.thread === COORD && event.origin === "hub";
  if (event.kind === STALL_KIND) return thread === COORD && isStallSignal(event);
  // The coordinator's own look back at the ledger; the answer rides on its next wake.
  if (event.kind === "ledger.lookup")
    return thread === COORD && event.thread === COORD && event.origin === "agent";
  // A worker's own memory.read (memory-read.ts); the topic rides on its next wake.
  if (event.kind === "memory.lookup") return event.thread === thread && event.origin === "agent";
  if (event.kind === "preview.finished") return event.origin === "hub" && event.thread === thread;
  if (event.kind === "message" || event.kind === "report") return event.thread === thread;
  // A refused request is news for the coordinator (daily limit, router wait, the person's no).
  if (event.kind === "thread.refused") return thread === COORD && event.thread === COORD;
  // Only the coordinator can hand a skipped image to a review through files.
  if (event.kind === "review.images.skipped")
    return thread === COORD && event.thread === COORD && event.origin === "hub";
  // The hub's check of a thread's branch goes to the coordinator, which hands work on.
  if (event.kind === "verify.finished" || event.kind === "verify.skipped")
    return thread === COORD && event.thread === COORD;
  if (event.kind === "delivery.progress")
    return (
      thread === COORD &&
      ["stopped", "review", "integrated", "cleanup"].includes(String(event.stage))
    );
  if (event.kind === "card.answered") {
    const card = cards.get(event.card as string);
    return card?.thread === thread && !confirmsProceeding(card, event.option, event.text);
  }
  if (event.kind === "card.relayed") return event.thread === thread;
  return false;
}

// Answers that only confirm what the thread went on with. They never wake it (deliverable), but
// the thread still has to learn the question is settled, or it reports the card as unanswered.
// The hub adds them to the thread's next wake; once delivered, the card stops proceeding.
export function confirmedAnswers(
  events: Event[],
  thread: string,
  cards: Map<string, Card>,
): Event[] {
  if (thread === COORD) return [];
  const { delivered, reserved } = queueIndex(events);
  return events.filter((e) => {
    if (e.kind !== "card.answered" || delivered.has(e.seq) || reserved.has(e.seq)) return false;
    const card = cards.get(e.card as string);
    return (
      card?.thread === thread &&
      card.answered?.seq === e.seq &&
      confirmsProceeding(card, e.option, e.text)
    );
  });
}
// The notice that stands for each card's answer. The hub writes a second one only when the first
// was never delivered, so the first no longer counts.
export function relaysOf(events: Event[]): Map<unknown, Event> {
  return new Map(events.filter((e) => e.kind === "card.relayed").map((e) => [e.card, e]));
}

// An answer its thread can act on only rides along with the coordinator's next wake. Once the
// thread has ended, nobody else can act on it, so it wakes the coordinator. A stall signal's end
// rides along the same way.
function withoutIdleRelays(pending: Event[], events: Event[]): Event[] {
  const idle = (relay: Event) =>
    isStallEnd(relay) ||
    (relay.kind === "card.relayed" &&
      relay.direct !== true &&
      !events.some(
        (e) =>
          e.thread === relay.about && (e.kind === "thread.closed" || e.kind === "thread.failed"),
      ));
  return pending.every(idle) ? [] : pending;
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
  return events.some(
    (request) =>
      request.kind === "message" &&
      request.readAction === "request" &&
      request.thread === COORD &&
      request.from === view.thread &&
      request.casmId === view.casmId &&
      !events.some(
        (d) =>
          d.thread === view.thread &&
          d.readAction !== undefined &&
          (d.readRequest === request.seq ||
            (d.readAction === "revoke" && d.seq > request.seq && d.readPath === request.readPath)),
      ),
  );
}

export function waitingAfter(events: Event[], thread: string) {
  return events.some(
    (e) =>
      Array.isArray(e.after) &&
      e.after.includes(thread) &&
      (e.kind === "thread.created"
        ? !events.some((r) => r.thread === e.thread && r.kind === "thread.closed")
        : isThreadRequest(e) &&
          !events.some(
            (r) =>
              (r.kind === "thread.created" && r.requestSeq === e.seq) ||
              (r.kind === "thread.refused" && r.about === e.seq),
          )),
  );
}

const sentences = new Intl.Segmenter("ja", { granularity: "sentence" });

// Keep offsets into the original text while hiding punctuation inside quotations
// and the period in a numbered list marker from the sentence segmenter.
function reportSentences(text: string) {
  const masked = text
    .replace(/「[^」]*」|『[^』]*』/gu, (quote) => "字".repeat(quote.length))
    .replace(/(^|[。！？!?\s])([0-9０-９]+)[.．](?=\s*\p{L})/gu, "$1$2、");
  return Array.from(sentences.segment(masked), ({ index, segment }) =>
    text.slice(index, index + segment.length).trim(),
  );
}

function resultOf(event: Event | undefined) {
  const fields = ["finding", "evidence", "unchecked", "next"] as const;
  const missing: string[] = [];
  const report = {} as Record<(typeof fields)[number], string>;
  for (const field of fields) {
    const value = event?.[field];
    const text = typeof value === "string" ? value.trim() : "";
    if (!/[\p{L}\p{N}]/u.test(text) || reportSentences(text).length > 2) missing.push(field);
    report[field] = text;
  }
  return missing.length
    ? { blocker: "結果報告の書き直し待ち（各1〜2文） " + missing.join("、") }
    : { report, first: reportSentences(report.finding)[0]! };
}

function unchangedBlocker(events: Event[], view: ThreadView, work: unknown, incomplete?: string) {
  if (view.deliveryHold) return "本人が結果報告を確認して納品前確認を解除するまで待ちます";
  // A worker may report again while the person's task is still outstanding.
  if ("humanWork" in view && view.humanWork) return "本人の作業が残っています";
  if (view.cards.some(isOpen)) return "未回答のカードがあります";
  if (view.undelivered.length) return "未配達の入力があります";
  if (view.state === "blocked") return "担当が停止中です";
  if (waitingRead(events, view)) return "資料の読み取り申請が残っています";
  if (verifyOf(events, view.thread)?.state === "running") return "検査中です";
  if (incomplete) return incomplete;
  if (work !== "review" && waitingAfter(events, view.thread))
    return "この案件の結果を待つ後続の案件があります";
}

function unchangedResult(
  events: Event[],
  mine: Event[],
  view: ThreadView,
  record: SessionRecord | null,
  closed?: Event,
): ThreadView["unchanged"] {
  const tree = record?.worktree;
  if (
    !closed?.unchanged &&
    (closed ||
      view.thread === COORD ||
      !view.casmId ||
      record?.mode !== "worktree" ||
      !tree?.base ||
      tree.removed ||
      tree.error ||
      tree.cloudConflict ||
      tree.head !== tree.base ||
      tree.commits !== 0 ||
      record.status !== "done" ||
      record.reason === "interrupted" ||
      record.turns.at(-1)?.status !== "done" ||
      approvedDelivery(events, view.thread) ||
      (view.state !== "review_ready" && !readyAgain(mine, view) && view.state !== "blocked"))
  )
    return;
  const declaration = mine.findLast((e) => e.kind === "state" && e.casmId === view.casmId);
  if (!closed && declaration?.state !== "review_ready") return;
  const result = resultOf(declaration);
  if (closed) return { automatic: closed.auto === true, ...(result.report && result) };
  const request = events.find((e) => e.seq === view.requestSeq && isThreadRequest(e));
  const automatic = request?.workKind === "review" || request?.workKind === "research";
  const check = mine.findLast(
    (e) => e.kind === "thread.unchanged" && e.casmId === view.casmId && e.turn === view.turns,
  );
  const blocker = unchangedBlocker(events, view, request?.workKind, result.blocker);
  return {
    automatic,
    ...result,
    ...(blocker && { blocker }),
    ...(check?.dirty === true && { dirty: true }),
    ...(check?.uncommitted === true && { uncommitted: true }),
  };
}

export function deriveThread(
  all: Event[],
  thread: string,
  recordOf: RecordLookup,
  cards = cardsOf(all),
): ThreadView {
  const ledger = ledgerOf(all);
  const view = baseView(ledger, thread, recordOf, cards);
  return resolveWait(view, (id) => baseView(ledger, id, recordOf, cards));
}

// What every thread's view reads from the same ledger. Built once per pass, so deriving all the
// threads reads the whole ledger a fixed number of times instead of several times per thread.
type Ledger = {
  // Visible events without the withdrawn ones, in ledger order.
  events: Event[];
  queue: ReturnType<typeof queueIndex>;
  // The same events grouped by their thread, each group in ledger order.
  byThread: Map<string, Event[]>;
  humanInputs: Event[];
  stallSeqs: Set<number>;
  relays: Map<unknown, Event>;
};
function ledgerOf(all: Event[], known = visible(all)): Ledger {
  const queue = queueIndex(known);
  const events = known.filter((e) => !queue.withdrawn.has(e.seq));
  const byThread = new Map<string, Event[]>();
  for (const event of events) {
    if (typeof event.thread !== "string") continue;
    const list = byThread.get(event.thread);
    if (list) list.push(event);
    else byThread.set(event.thread, [event]);
  }
  return {
    events,
    queue,
    byThread,
    humanInputs: events.filter(isHumanInput),
    stallSeqs: new Set(events.filter(isStallSignal).map((e) => e.seq)),
    relays: relaysOf(events),
  };
}

// Answers and ordinary messages can wake the worker while the task is still open.
function pendingHumanWork(mine: Event[], casmId: string | null) {
  if (!casmId) return;
  let work: ThreadView["humanWork"];
  let declared: Event | undefined;
  for (const e of mine) {
    if (e.kind === "message" && e.origin === "human" && work && e.workResult === work.seq)
      work = undefined;
    if (e.casmId !== casmId) continue;
    if (e.kind === "state" && e.origin === "agent") {
      // Compare at declaration time. A result can arrive before turn.finished
      // and must also settle an identical repeat already written in this turn.
      declared =
        work && e.task === work.task && e.steps === work.steps && e.result === work.result
          ? undefined
          : e;
    }
    if (e.kind !== "turn.finished" || e.status !== "done" || !declared || declared.turn !== e.turn)
      continue;
    const { seq, state, waitFor, task, steps, result, cardOnly } = declared;
    if (
      state === "blocked" &&
      waitFor === "human" &&
      !cardOnly &&
      typeof task === "string" &&
      typeof steps === "string" &&
      typeof result === "string"
    )
      work = { start: work?.start ?? seq, seq, task, steps, result };
  }
  return work;
}

function baseView(
  ledger: Ledger,
  thread: string,
  recordOf: RecordLookup,
  cards: Map<string, Card>,
): ThreadView {
  const { events, queue } = ledger;
  const mine = ledger.byThread.get(thread) ?? [];
  const session = currentSession(mine, thread);
  const created = mine.find((e) => e.kind === "thread.created") ?? null;
  const casmId = (session?.casmId as string | undefined) ?? null;
  const record = casmId === null ? null : recordOf(casmId);
  const hold = mine.findLast((e) => e.kind === "delivery.hold");
  const turnsFinished = mine.filter((e) => e.kind === "turn.finished" && e.casmId === casmId);
  const lastTurn = turnsFinished.at(-1) ?? null;
  const { delivered, refused } = queue;
  const myCards = [...cards.values()].filter((card) => card.thread === thread);
  const openCards = myCards.filter(isBlocking);
  let lastHumanSeq = session?.seq ?? 0;
  const humanInputs = ledger.humanInputs.filter((e) => deliverable(e, thread, cards));
  for (const event of humanInputs) if (event.seq > lastHumanSeq) lastHumanSeq = event.seq;
  let autonomousWakes = 0;
  const humanSeqs = new Set(humanInputs.map((e) => e.seq));
  // A wake that carried only stall signals does not count toward the limit.
  const { stallSeqs } = ledger;
  // A wake that only carried the worker's own lookups (the coordinator's ledger.read, anyone's
  // memory.read) is free a few times per input from the person, so checking the facts does not use
  // up the limit; past that it counts, so repeated lookups still stop.
  const lookups = new Set(
    mine
      .filter(
        (e) =>
          (e.kind === "ledger.lookup" && thread === COORD) ||
          (e.kind === "memory.lookup" && e.origin === "agent"),
      )
      .map((e) => e.seq),
  );
  let freeLookups = FREE_LOOKUP_WAKES;
  for (const event of mine)
    if (
      event.kind === "delivered" &&
      event.compact !== true &&
      event.steered !== true &&
      event.seq > lastHumanSeq &&
      !(event.seqs as number[]).some((seq) => humanSeqs.has(seq))
    ) {
      const seqs = event.seqs as number[];
      if (seqs.length > 0 && seqs.every((seq) => stallSeqs.has(seq))) continue;
      if (freeLookups > 0 && seqs.length > 0 && seqs.every((seq) => lookups.has(seq)))
        freeLookups -= 1;
      else autonomousWakes += 1;
    }
  const closed = mine.find((e) => e.kind === "thread.closed");
  const failedEvent = mine.findLast((e) => e.kind === "thread.failed") ?? null;
  const coordFailed =
    thread === COORD
      ? (events.findLast((e) => e.kind === "coordinator.failed" && e.seq > (session?.seq ?? 0)) ??
        null)
      : null;
  const pausedEvent =
    (thread === COORD ? events : mine).findLast(
      (e) =>
        (thread === COORD ? e.kind === "coordinator.paused" : e.kind === "thread.paused") &&
        (thread === COORD || e.thread === thread) &&
        e.seq > lastHumanSeq,
    ) ?? null;
  // New branch results wait for an explicit release by their review report.
  // Older hubs wrote the report first, so still hold those while a check runs.
  const released = new Set<number>();
  const checking = new Map<number, unknown>();
  if (thread === COORD)
    for (const event of events) {
      if (event.kind === "report" && typeof event.verifySeq === "number")
        released.add(event.verifySeq);
      if (event.kind === "verify.started" && event.approval === undefined)
        checking.set(event.seq, event.about);
      if (event.kind === "verify.finished") checking.delete(event.started as number);
    }
  const quiet = new Set<number>();
  if (thread === COORD) reviewChains(events, quiet);
  const awaitingCheck = new Set(checking.values());
  const { relays } = ledger;
  const pending = closed
    ? []
    : events
        .filter(
          (e) =>
            deliverable(e, thread, cards) &&
            !quiet.has(e.seq) &&
            !delivered.has(e.seq) &&
            !(e.kind === "card.relayed" && relays.get(e.card) !== e) &&
            !(e.holdForReview === true && !released.has(e.seq)) &&
            !(e.kind === "report" && e.state === "review_ready" && awaitingCheck.has(e.about)) &&
            !(e.kind === "message" && refused.has(e.seq)),
        )
        .map((e) => (queue.promoted.has(e.seq) ? { ...e, interrupt: true } : e));
  const notices = thread === COORD ? [] : pending.filter(isNotice);
  const undelivered = thread === COORD
    ? withoutIdleRelays(pending, events)
    : notices.length ? pending.filter((e) => !isNotice(e)) : pending;
  let waitFor: string | undefined;
  let state: ThreadState;
  let reason: string | null = null;
  const missingTurn =
    record !== null && record.status !== "running" && record.turns.length > turnsFinished.length;
  if (closed) state = "done";
  else if (failedEvent !== null) {
    state = "failed";
    reason = (failedEvent.reason as string) ?? null;
  } else if (coordFailed !== null) {
    state = "failed";
    reason = (coordFailed.reason as string) ?? null;
  } else if (record !== null && record.status === "running") state = "working";
  else if (
    record === null &&
    thread !== COORD &&
    (lastTurn?.status === "failed" ||
      mine.some((e) => e.kind === "thread.started") ||
      (lastTurn && (created?.awaitingBase || mine.some((e) => e.kind === "thread.deferred"))))
  ) {
    state = "failed";
    reason = "スレッドのセッション記録がありません";
  } else if (record === null)
    state =
      session === null
        ? "idle"
        : created?.awaitingBase === true ||
            (Array.isArray(created?.after) && created.after.length > 0) ||
            mine.some((e) => e.kind === "thread.deferred")
          ? "waiting"
          : "working";
  else if (missingTurn || (record.status === "failed" && record.turns.length === 0)) {
    state = "failed";
    reason = record.reason ?? "turn not recorded";
  } else if (lastTurn !== null && lastTurn.status === "failed") {
    state = "failed";
    reason = (lastTurn.reason as string) ?? null;
  } else if (lastTurn?.status === "interrupted") state = "idle";
  else if (pausedEvent !== null) {
    state = "paused";
    reason = (pausedEvent.reason as string) ?? null;
  } else if (openCards.length > 0) state = "blocked";
  else {
    const declared = mine.findLast(
      (e) =>
        e.kind === "state" && lastTurn !== null && e.turn === lastTurn.turn && e.casmId === casmId,
    );
    state = declared === undefined ? "idle" : (declared.state as ThreadState);
    if (state === "blocked" && typeof declared?.waitFor === "string") waitFor = declared.waitFor;
    if (declared !== undefined) reason = (declared.reason as string) ?? null;
  }
  const humanWork = state === "done" ? undefined : pendingHumanWork(mine, casmId);
  // A follow-up turn can finish without resolving the person's task. Neither
  // idle nor review_ready should allow the hub to close this thread yet.
  if (humanWork && (state === "idle" || state === "review_ready")) {
    state = "blocked";
    waitFor = "human";
    reason = humanWork.task;
  }
  // Only a delivery in this session and turn can explain the current work or stop.
  const turn = state === "working" ? turnsFinished.length + 1 : lastTurn?.turn;
  const receivedAnswer =
    (state === "working" || state === "blocked") &&
    mine.some(
      (e) =>
        e.kind === "delivered" &&
        e.casmId === casmId &&
        e.turn === turn &&
        (e.seqs as number[]).some(
          (seq) => delivered.has(seq) && myCards.some((c) => c.answered?.seq === seq),
        ),
    );
  const notice = readNotice(events, thread, casmId, turn, state, undelivered, delivered);
  const rejection = state === "blocked" && lastTurn && turnRejection(mine, thread, casmId, turn);
  // Coordinator provenance belongs to individual inputs and outputs, never to the session.
  // Older handoff notices carried the coordinator's context on the source thread.
  const traced =
    thread === COORD
      ? []
      : mine.filter(
          (e) =>
            e.kind !== "message.rerouted" &&
            e.kind !== "thread.handoff" &&
            !(e.kind === "thread.closed" && e.from === COORD && e.handedTo),
        );
  // The person's latest taint.cleared lifts the marks it covered. The records stay in the ledger,
  // and anything marked after it (a later read outside, or tainted input) marks the thread again.
  const taintCleared = taintClearedOf(mine);
  const provenance = taintCleared ? traced.filter((e) => e.seq > taintCleared.through) : traced;
  const posts = mine.filter((e) => e.kind === "post");
  const progress = mine.findLast((e) => e.kind === "progress");
  const selection = mine.findLast(
    (e) =>
      e.kind === "thread.target" || (e.kind === "delivery.progress" && e.stage === "integrated"),
  );
  const target =
    selection?.kind === "thread.target"
      ? selection
      : (mine.findLast((e) => e.kind === "thread.base") ?? created);
  const view: ThreadView = {
    thread,
    role: created?.role === "coordinator" || thread === COORD ? "coordinator" : "thread",
    title: (created?.title as string) ?? (thread === COORD ? "調整役" : thread),
    agent: (session?.agent as string) ?? (created?.agent as string) ?? "",
    model: record?.model ?? null,
    effort: record?.effort ?? null,
    ...(record?.ranModel && { ranModel: record.ranModel }),
    casmId,
    targetRef: typeof target?.targetRef === "string" ? target.targetRef : null,
    branch: record?.worktree?.branch ?? record?.cloud?.branch ?? null,
    handle: (session?.handle as string) ?? null,
    createdAt: (created?.at as string) ?? null,
    createdSeq: created?.seq ?? null,
    requestSeq: typeof created?.requestSeq === "number" ? created.requestSeq : null,
    state,
    ...(closed?.from === COORD &&
      !closed.unchanged &&
      (typeof closed.handedTo === "string"
        ? { handedTo: closed.handedTo }
        : { closedFailed: true })),
    reason,
    lastPost: (posts.at(-1)?.text as string) ?? null,
    progress: (progress?.items as { text: string; status: string }[]) ?? null,
    cards: myCards,
    undelivered,
    ...(notices.length && { notices }),
    ...(waitFor && { waitFor }),
    ...(humanWork && { humanWork }),
    ...(notice && { readNotice: notice }),
    ...(receivedAnswer && { receivedAnswer }),
    ...(rejection && { turnRejection: rejection }),
    rejected: mine.filter((e) => e.kind === "protocol.rejected").length,
    inheritedTainted: provenance.some(
      (e) =>
        e.taintSource === "inherited" ||
        e.inherited === true ||
        (e.tainted === true && ["message", "thread.created", "thread.deferred"].includes(e.kind)),
    ),
    deliveryHold: hold?.hold === true
      ? {
          seq: hold.seq,
          at: hold.at,
          origin: hold.origin,
          ...(typeof hold.from === "string" && { from: hold.from }),
          reason: typeof hold.reason === "string" ? hold.reason : null,
        }
      : null,
    directTainted: provenance.some(
      (e) =>
        e.taintSource === "direct" ||
        (e.kind === "turn.finished" && e.tainted === true && e.taintSource !== "inherited"),
    ),
    directTaints: directTaints(provenance),
    tainted: provenance.some((e) => e.tainted === true),
    ...(taintCleared && { taintCleared }),
    taintMark: taintMarkSeq(provenance),
    turns: turnsFinished.length,
    lastHumanSeq,
    autonomousWakes,
    ...(created?.waitDelivery === true && { waitDelivery: true }),
    ...(closed && {
      adopted: mine.some(
        (e) => e.kind === "thread.closed" && e.verdict === "adopted" && !!e.merged,
      ),
    }),
    after: Array.isArray(created?.after) ? (created.after as string[]) : [],
  };
  const unchanged = unchangedResult(events, mine, view, record, closed);
  if (unchanged) view.unchanged = unchanged;
  else view.delivery = deliveryState(mine, record, state, undelivered.length > 0, events);
  return view;
}
// A failure or handoff remains a failure for dependencies. A clean result is a success.
export function dependencyView(view: ThreadView): ThreadView {
  return view.closedFailed || view.handedTo ? { ...view, state: "failed" } : view;
}
export function dependencyIndex(views: ThreadView[]): Map<string, ThreadView> {
  return new Map(views.map((view) => [view.thread, dependencyView(view)]));
}
export function deriveAll(events: Event[], recordOf: RecordLookup): ThreadView[] {
  const known = visible(events);
  const cards = cardsOf(known);
  const ids = threadIds(known);
  if (!ids.includes(COORD)) ids.unshift(COORD);
  const ledger = ledgerOf(events, known);
  const views = new Map(ids.map((id) => [id, baseView(ledger, id, recordOf, cards)]));
  return [...views.values()].map((view) => resolveWait(view, (id) => views.get(id)));
}

export function deliveryGate(
  events: Event[],
  thread: string,
  pending = deriveThread(events, thread, () => null).undelivered.length > 0,
) {
  const last = events.findLast(
    (e) =>
      e.thread === thread &&
      ["delivery.hold", "delivery.gate", "delivery.progress", "delivery.approved", "thread.closed"].includes(e.kind),
  );
  const prior = suspended(events, thread);
  if (prior)
    return { ...prior.conflict, reason: "承認後に衝突を解消したため、変更内容を確認します" };
  return last?.kind === "delivery.gate" && !clearedDeliveryBlock(events, last, pending)
    ? last
    : undefined;
}

export function automaticBlock(view: ThreadView) {
  if (view.deliveryHold) return holdLabel(view.deliveryHold);
  if (view.cards.some(isBlocking)) return "未回答のカードがあります";
  if (view.cards.some(isOpen)) return "推奨で進めたカードが未確認です";
  if (view.undelivered.length) return pendingInputReason;
  // Any rejected line in the thread's history, even one corrected later, keeps it out.
  if (view.rejected)
    return "受理されなかった @casm 行（プロトコル拒否）があるため、自動では取り込みません。本人の承認で納品できます";
  if (view.directTainted) return directTaintReason(view.directTaints ?? [], view.taintCleared);
  if (view.delivery?.resolutionPending) return "承認後に衝突を解消したため、変更内容を確認します";
}

// Keep the stored reason stable for replay. Describe the current queue only when rendering.
type PendingReason = (view: ThreadView) => string;
function describeReason(view: ThreadView, reason: string, pending: PendingReason) {
  return reason === pendingInputReason && view.undelivered.length ? pending(view) : reason;
}

function excluded(reason: string): DeliveryAutomation {
  return { state: "excluded", reason };
}

// Policy alone cannot tell us who approved a delivery already in flight.
export function deliveryAutomation(
  events: Event[],
  view: ThreadView,
  mode: AutonomyPolicy["delivery"]["mode"],
  authorized: boolean,
  verifying: boolean,
  pending: PendingReason = pendingSummary,
): DeliveryAutomation {
  const { delivery, thread } = view;
  if (delivery?.owner === "hub") {
    const approval = approvedDelivery(events, thread);
    if (approval) return { state: approval.auto ? "running" : "approved" };
    // Updating the worktree can precede approval in either policy.
    return { state: mode === "auto" ? "waiting" : "manual" };
  }
  if (mode === "manual") return { state: "manual" };
  if (delivery?.reason) return excluded(describeReason(view, delivery.reason, pending));
  if (delivery?.stage === "integrated") return excluded("中間統合後の納品には承認が必要です");
  if (delivery?.stage !== "review") return excluded(delivery?.next ?? "作業が完了していません");
  if (!view.casmId || !view.handle || !view.branch)
    return excluded("作業セッションまたは作業ブランチを確認できません");
  if (!authorized) return excluded("端末または passkey による自動取り込みの設定承認が必要です");
  const block = automaticBlock(view);
  if (block) return excluded(describeReason(view, block, pending));
  if (view.state !== "review_ready") return excluded("スレッドがレビュー待ちの状態ではありません");
  const gate = deliveryGate(events, thread, view.undelivered.length > 0);
  if (gate && !verifying) return excluded(describeReason(view, String(gate.reason), pending));
  return { state: "waiting" };
}

export type DecisionPolicy = AutonomyPolicy & {
  authorized?: boolean;
  verify?: VerifyConfig | null;
  // project.json has a verify the hub cannot read (verifyConfigInvalid).
  verifyInvalid?: boolean;
};

export function decisionPolicy(config: ProjectConfig, events: Event[]) {
  return {
    ...policyOf(config),
    authorized: autoAuthorized(config, events),
    verify: verifyConfig(config),
    verifyInvalid: verifyConfigInvalid(config),
  };
}

// A gate can outlive a check. Hide only waits the hub can clear on its own.
// Unknown reasons stay visible, including when the producer changes its wording.
const automaticWaits = new Set([
  pendingInputReason,
  "未回答のカードがあります",
  "推奨で進めたカードが未確認です",
  "スレッドの作業完了を待っています",
  "納品案が変わりました",
  "verify を実行中です",
  "最新コミットの verify が通過していません",
]);

export function approvalReason(
  view: ThreadView,
  policy: DecisionPolicy,
  gate?: Record<string, unknown>,
) {
  if (view.deliveryHold) return holdLabel(view.deliveryHold);
  if (policy.delivery.mode === "manual") return view.delivery?.next;
  if (policy.authorized === false)
    return "端末または passkey による自動取り込みの設定承認が必要です";
  if (view.rejected || view.directTainted) return automaticBlock(view);
  if (!gate) return;
  const reason = String(gate.reason);
  if (automaticWaits.has(reason)) return;
  if (policy.verify?.screenshot && MISSING_UI_IMAGE_REASONS.includes(reason))
    return;
  return reason;
}

// A check the hub cannot read never passes, in either policy. Say so as a stop instead of
// letting the gate's wait wording hide the work from the list and the notices.
function verifyConfigFailure(view: ThreadView, policy: DecisionPolicy) {
  const { delivery } = view;
  if (
    policy.verifyInvalid &&
    view.state === "review_ready" &&
    delivery?.stage === "review" &&
    delivery.head
  )
    return VERIFY_CONFIG_INVALID;
}

// A failed check cannot be approved. Show a stop so holdUnprepared doesn't
// fold it into the count of approvals that will eventually become ready.
function automaticCheckFailure(events: Event[], view: ThreadView, policy: DecisionPolicy) {
  const { thread, delivery } = view;
  if (
    policy.delivery.mode !== "auto" ||
    policy.authorized === false ||
    !policy.verify ||
    view.deliveryHold ||
    view.directTainted ||
    view.state !== "review_ready" ||
    delivery?.stage !== "review" ||
    !delivery.head
  )
    return;
  const check = verifyOf(events, thread);
  if (check?.state !== "failed" || check.commit !== delivery.head) return;
  const key = verifyKey(policy.verify);
  const started = events.findLast((e) => e.kind === "verify.started" && e.about === thread);
  if (
    started?.commandKey !== key ||
    pendingRetry(events, thread, delivery.head, key) ||
    verifyWaitOf(events, thread)
  )
    return;
  return "ホスト検査に失敗しました" + (check.reason ? "（" + check.reason + "）" : "");
}

export function awaitsRecheck(
  view: ThreadView,
  policy: DecisionPolicy,
  gate?: Record<string, unknown>,
) {
  const { delivery } = view;
  return (
    !!delivery?.recheck &&
    delivery.stage === "review" &&
    view.state === "review_ready" &&
    !!approvalReason(view, policy, gate)
  );
}

const IMAGE = /\.(?:png|jpe?g|webp|gif)$/i;
export function decisionsOf(
  events: Event[],
  views: ThreadView[],
  policy: DecisionPolicy,
  ssh: { operations: string[]; command: string } | null = null,
  pending: PendingReason = pendingSummary,
): DecisionsResponse {
  const items: Decision[] = [];
  for (const view of views) {
    const { thread, title, delivery } = view;
    const open = view.cards.filter(isOpen);
    if (view.state !== "done" && view.state !== "failed")
      for (const card of open)
        items.push({ id: card.card, kind: "ask", thread, title, reason: card.question, card });
    const discard = pendingDiscard(events, thread);
    if (discard) {
      if (discard.kind === "discard.proposed")
        items.push({ kind: "discard", stage: "proposal", id: "discard:" + discard.seq,
          thread, title, reason: String(discard.reason), proposal: discard.seq,
          head: String(discard.head), branch: String(discard.branch), remote: !!discard.remoteId });
      continue;
    }
    const stopped = events.findLast((e) => e.thread === thread &&
      (e.kind.startsWith("discard.") || e.kind === "thread.closed" || e.kind === "turn.finished" ||
        e.kind === "delivery.hold"));
    if (stopped?.kind === "discard.stopped") {
      items.push({ kind: "stop", stage: "discard", id: "stop:" + thread, thread, title,
        reason: String(stopped.reason) });
      continue;
    }
    const display = threadDisplay(view);
    if (view.humanWork) {
      items.push({
        kind: "stop",
        stage: "human_work",
        id: "work:" + thread + ":" + view.humanWork.start,
        thread,
        title,
        reason: view.humanWork.task,
        humanWork: view.humanWork,
      });
    }
    if (ssh?.operations.includes(thread)) continue;
    if (delivery?.stage === "conflict" && (open.length || suspended(events, thread))) continue;
    const prior = delivery?.stage === "review" && suspended(events, thread);
    const resolution = prior
      ? (events.findLast(
          (e) =>
            e.kind === "delivery.resolution" &&
            e.thread === thread &&
            e.seq > prior.conflict.seq &&
            e.head === delivery?.head &&
            !staleResolution(events, e),
        )?.resolution as Resolution | undefined)
      : undefined;
    if (prior && delivery?.review && !resolution && !delivery.reason) continue;
    const gate = deliveryGate(events, thread, view.undelivered.length > 0);
    const failure =
      verifyConfigFailure(view, policy) ?? automaticCheckFailure(events, view, policy);
    const approval = delivery?.stage === "review" ? approvalReason(view, policy, gate) : undefined;
    if (
      delivery &&
      (["stopped", "cleanup", "legacy"].includes(delivery.stage) ||
        (delivery.stage === "review" && (delivery.reason || failure)) ||
        (delivery.stage === "checks" &&
          /changes_requested|review_required|\((?:fail|cancel)\)/i.test(delivery.reason ?? "")))
    ) {
      items.push({
        kind: "stop",
        id: "stop:" + thread,
        thread,
        title,
        reason: describeReason(view, delivery.reason ?? failure ?? delivery.next, pending),
        stage: delivery.stage,
      });
    } else if (
      delivery &&
      (delivery.stage === "conflict" ||
        (delivery.review &&
          (delivery.stage === "integrated" ||
            (delivery.stage === "review" && view.state === "review_ready" && approval))))
    ) {
      // Shown, not enforced: the person may still approve held work nobody else has checked.
      const review = independentReview(events, view);
      const base = describeReason(view, delivery.reason ?? approval ?? delivery.next, pending);
      const reason =
        review && (review.state === "missing" || review.state === "requested")
          ? base + "　" + independentReviewLabel(review)
          : base;
      // filesOf leaves out what must not stand as delivery evidence, like in-progress previews.
      const images = filesOf(events, thread)
        .filter((path) => IMAGE.test(path))
        .toReversed();
      items.push({
        kind: "delivery",
        ...(delivery.review && { review: delivery.review }),
        ...(prior &&
          resolution && {
            resolution,
            shots: resolutionShots(events, thread, prior.approval, resolution),
          }),
        ...(images.length > 0 && { images }),
        id: "delivery:" + thread,
        thread,
        title,
        reason,
        stage: delivery.stage,
      });
    } else if (awaitsRecheck(view, policy, gate)) {
      // An approval that went back to the coordinator keeps its place, so pressing its button
      // never makes it vanish; it says why it cannot be approved and stays out of the counts.
      items.push({
        kind: "delivery",
        id: "delivery:" + thread,
        thread,
        title,
        reason: delivery!.recheck!,
        stage: delivery!.stage,
        recheck: delivery!.recheck!,
      });
    } else if (
      view.state === "failed" ||
      (view.state === "paused" && !open.length) ||
      display.state === "read_setup" ||
      (display.state === "no_question" && !view.humanWork)
    ) {
      items.push({
        kind: "stop",
        id: "stop:" + thread,
        thread,
        title,
        reason:
          (view.state === "blocked" ? display.summary : view.reason) ?? "作業が停止しています",
        stage: view.state,
      });
    }
  }
  for (const key of ssh?.operations ?? []) {
    const view = views.find((v) => v.thread === key);
    items.push({
      kind: "stop",
      stage: "ssh_locked",
      id: "ssh:" + key,
      thread: view?.thread ?? null,
      title: view?.title ?? key,
      reason: "SSH 鍵の解除を待っています: " + ssh!.command,
    });
  }
  const counts: DecisionsResponse["counts"] = { ask: 0, delivery: 0, stop: 0, total: 0, rechecking: 0 };
  for (const item of items) {
    if (item.kind === "delivery" && item.recheck) {
      counts.rechecking = (counts.rechecking ?? 0) + 1;
      continue;
    }
    if (item.kind === "discard") counts.discard = (counts.discard ?? 0) + 1;
    else counts[item.kind]++;
    counts.total++;
  }
  return { items, counts, cursor: events.at(-1)?.seq ?? 0 };
}
