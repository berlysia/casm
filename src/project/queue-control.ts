import { approvedDelivery } from "./delivery-state.ts";
import { legacyReservations } from "./steer-inbox.ts";
import { failure, hashPrompt } from "../state.ts";
import type { RelaySpan } from "./body.ts";
import { deriveThread, isPersonMessage, visible } from "./derive.ts";
import { messageControl, interruptibleWorker } from "./queue-view.ts";
import { queueIndex } from "./queue-state.ts";
import { appendEvents, COORD, type Event, type NewEvent } from "./store.ts";
import { recordLookup } from "./thread.ts";
import type { QueueMessage, ThreadView } from "./types.ts";

export function changeMessage(
  dir: string,
  project: string,
  thread: string,
  seq: number,
  action: "withdraw" | "promote",
  by: string,
) {
  if (!Number.isSafeInteger(seq) || seq < 1) throw failure(2, "Invalid message seq");
  let message!: QueueMessage;
  const written = appendEvents(dir, project, (all) => {
    const events = visible(all);
    const e = events.find((event) => event.seq === seq && event.thread === thread);
    if (!e || !isPersonMessage(e)) throw failure(4, "This event is not a controllable message");
    const lookup = recordLookup(dir);
    const view = deriveThread(events, thread, lookup);
    const queue = queueIndex(events);
    for (const reserved of legacyReservations(dir, project)) queue.reserved.add(reserved);
    const flags = messageControl(e, queue, view, lookup);
    const withdraw = action === "withdraw";
    if (!(withdraw ? flags.canWithdraw : flags.canPromote)) {
      if (
        !withdraw &&
        flags.canWithdraw &&
        !flags.interrupt &&
        Date.now() < (queue.nextInterrupt.get(thread) ?? 0)
      )
        throw failure(4, "Wait three seconds between interrupts");
      const reason =
        view.state === "failed" || view.state === "done"
          ? view.state
          : flags.deliveryState !== "queued"
            ? flags.deliveryState
            : flags.interrupt
              ? "already promoted"
              : "worker has no safely resumable local turn";
      throw failure(4, "Queue conflict: " + reason);
    }
    const control = {
      kind: withdraw ? "message.withdrawn" : "message.promoted",
      thread,
      origin: "human" as const,
      assurance: "tailnet",
      by,
      about: seq,
    };
    message = {
      ...e,
      ...flags,
      deliveryState: withdraw ? "withdrawn" : "queued",
      interrupt: !withdraw || flags.interrupt,
      canWithdraw: !withdraw,
      canReroute: !withdraw,
      canPromote: false,
    };
    return [control];
  });
  return {
    seq,
    operationSeq: written[0]!.seq,
    message,
    draft:
      action === "withdraw"
        ? {
            thread,
            text: String(message.text),
            ...(message.attachments && { attachments: message.attachments.map((file) => file.id) }),
            replyTo: typeof message.replyTo === "number" ? message.replyTo : null,
          }
        : null,
  };
}

export function claimDelivery(
  dir: string,
  project: string,
  expected: ThreadView,
  pending: Event[],
  target: { casmId: string; turn: number } & (
    | {
        prompt: string;
        relays?: RelaySpan[];
        slot?: "human";
        compact?: boolean;
        hook?: never;
      }
    | { hook: true; prompt?: never; relays?: never; compact?: never }
  ),
) {
  return appendEvents(dir, project, (events) => {
    const view = deriveThread(events, expected.thread, recordLookup(dir));
    const queue = queueIndex(visible(events));
    if (
      approvedDelivery(events, view.thread) ||
      view.state !== expected.state ||
      view.casmId !== expected.casmId ||
      view.turns !== expected.turns ||
      [...queue.claims.values()].some((e) => e.thread === view.thread)
    )
      return [];
    const legacy = new Set(legacyReservations(dir, project));
    if (pending.some((e) => legacy.has(e.seq))) return [];
    // A withdrawal or promotion between building the prompt and launching invalidates it.
    if (
      view.notices?.length !== expected.notices?.length ||
      view.notices?.some((e, i) => e.seq !== expected.notices?.[i]?.seq) ||
      view.undelivered.length !== expected.undelivered.length ||
      view.undelivered.some(
        (e, i) =>
          e.seq !== expected.undelivered[i]?.seq ||
          e.interrupt !== expected.undelivered[i]?.interrupt,
      )
    )
      return [];
    return [
      {
        kind: "queue.claimed",
        origin: "hub",
        thread: view.thread,
        seqs: pending.map((e) => e.seq),
        casmId: target.casmId,
        turn: target.turn,
        ...("slot" in target && { slot: target.slot }),
        ...(target.hook && { hook: true }),
        ...(target.compact && { compact: true }),
        ...(target.prompt !== undefined && { promptSha256: hashPrompt(target.prompt) }),
        ...(target.relays?.length && { relays: target.relays }),
      },
    ];
  })[0];
}

export function finishClaim(claim: Event, delivered: boolean): NewEvent {
  return {
    kind:
      delivered && (claim.compact === true || (claim.seqs as number[]).length > 0)
        ? "delivered"
        : "queue.released",
    origin: "hub",
    thread: claim.thread!,
    claim: claim.seq,
    seqs: claim.seqs,
    casmId: claim.casmId,
    turn: claim.turn,
    ...(claim.hook === true && { steered: true }),
    ...(claim.compact === true && { compact: true }),
  };
}

// The card notices in a prompt already sent. A claim from before they were marked gives none, and
// the prompt then stays whole.
export function sentRelays(events: Event[], casmId: string, prompt: string): RelaySpan[] {
  const claim = events.findLast(
    (e) =>
      e.kind === "queue.claimed" && e.casmId === casmId && e.promptSha256 === hashPrompt(prompt),
  );
  return (claim?.relays as RelaySpan[] | undefined) ?? [];
}

// Run only under the sweep lock. A replacement Hub can distinguish "before launch" from
// "after launch, before delivered" even when the worker finished before Hub restarted.
export function reconcileLaunches(dir: string, project: string) {
  appendEvents(dir, project, (events) => {
    const lookup = recordLookup(dir);
    const out: NewEvent[] = [];
    for (const claim of queueIndex(visible(events)).claims.values()) {
      if (claim.hook) continue;
      const record = lookup(String(claim.casmId));
      const turn = Number(claim.turn);
      const running =
        record?.status === "running" &&
        record.turns.length + 1 === turn &&
        hashPrompt(record.prompt) === claim.promptSha256;
      // The launcher saves a running record before telling the supervisor to start. Keep
      // that reservation until the worker produces output or writes its finished turn.
      if (running && record.lastOutputAt === null) continue;
      const started = running || record?.turns[turn - 1]?.promptSha256 === claim.promptSha256;
      out.push(finishClaim(claim, started));
      if (
        !record &&
        claim.thread === COORD &&
        deriveThread(events, COORD, lookup).casmId === claim.casmId
      )
        out.push({
          kind: "coordinator.failed",
          origin: "hub",
          thread: COORD,
          reason: "配達確保後に調整役の起動が中断されました",
        });
    }
    return out;
  });
}

// Bind a cancellation to this session/turn. Once this wins the project lock a later
// withdrawal cannot remove the reason for waking the interrupted worker.
export function reserveInterrupt(
  dir: string,
  project: string,
  expected: ThreadView,
  turn: number,
  automatic?: { seqs: number[]; reason: string },
) {
  let ready = false;
  appendEvents(dir, project, (events) => {
    const lookup = recordLookup(dir);
    const view = deriveThread(events, expected.thread, lookup);
    const record = view.casmId && lookup(view.casmId);
    if (
      !record ||
      record.status !== "running" ||
      record.turns.length + 1 !== turn ||
      view.casmId !== expected.casmId ||
      view.state !== "working"
    )
      return [];
    if (view.thread !== COORD && !interruptibleWorker(record)) return [];
    const reserved = queueIndex(visible(events)).reserved;
    const seqs =
      automatic?.seqs ??
      view.undelivered
        .filter((e) => e.interrupt === true && !reserved.has(e.seq))
        .map((e) => e.seq);
    if (!seqs.length) return [];
    if (automatic && !seqs.some((seq) => !reserved.has(seq))) return [];
    if (automatic && !seqs.every((seq) => view.undelivered.some((e) => e.seq === seq))) return [];
    ready = true;
    const kind = view.thread === COORD ? "coord.interrupt" : "thread.interrupt";
    if (
      events.some(
        (e) =>
          e.kind === kind &&
          e.casmId === view.casmId &&
          e.turn === turn &&
          Array.isArray(e.seqs) &&
          seqs.every((seq) => (e.seqs as number[]).includes(seq)),
      )
    )
      return [];
    return [
      {
        kind,
        origin: "hub",
        thread: view.thread,
        seqs,
        casmId: view.casmId,
        turn,
        reason: automatic?.reason ?? "promoted",
      },
    ];
  });
  return ready;
}
