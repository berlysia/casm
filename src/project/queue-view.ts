import { resumeLocationProblem } from "./git.ts";
import type { SessionRecord } from "../state.ts";
import { legacyReservations } from "./steer-inbox.ts";
import { deriveThread, isPersonMessage, visible, type RecordLookup } from "./derive.ts";
import { queueIndex, type QueueIndex } from "./queue-state.ts";
import { COORD, readConfig } from "./store.ts";
import type { Event, ThreadView, QueueMessage, QueueMessageState } from "./types.ts";

function deliveryStateOf(seq: number, queue: QueueIndex): QueueMessageState["deliveryState"] {
  if (queue.withdrawn.has(seq)) return "withdrawn";
  if (queue.reserved.has(seq)) return "delivering";
  if (queue.delivered.has(seq)) return "delivered";
  if (queue.replay.has(seq)) return "redelivering";
  if (queue.interrupting.has(seq)) return "delivering";
  if (queue.refused.has(seq)) return "refused";
  return "queued";
}

export function interruptibleWorker(record: SessionRecord | null) {
  return Boolean(
    record?.nativeId &&
    record.status === "running" &&
    record.pid &&
    record.mode !== "cloud" &&
    resumeLocationProblem(record) === null,
  );
}

export function messageControl(
  e: Event,
  queue: QueueIndex,
  view: ThreadView,
  lookup: RecordLookup,
): QueueMessageState {
  const seq = e.seq;
  const interrupt = e.interrupt === true || queue.promoted.has(seq);
  const deliveryState = deliveryStateOf(seq, queue);
  const editable =
    e.kind === "message" &&
    deliveryState === "queued" &&
    view.state !== "done" &&
    (view.state !== "failed" ||
      (view.thread !== COORD && e.origin === "agent" && e.from === COORD && !e.vouched));
  // A worker needs its existing native session and worktree to resume. Remote cloud jobs
  // cannot be stopped by cancelling the local supervisor.
  const record = view.state === "working" && view.casmId ? lookup(view.casmId) : null;
  const resumable =
    view.thread === COORD ||
    view.state !== "working" ||
    (editable && !interrupt && interruptibleWorker(record));
  return {
    deliveryState,
    interrupt,
    canWithdraw: editable,
    ...(editable && !isPersonMessage(e) && { withdrawRequiresPasskey: true }),
    canReroute: editable && e.readAction === undefined && e.readPins === undefined,
    ...(queue.rerouted.has(seq) && { rerouteRequestSeq: queue.rerouted.get(seq)! }),
    canPromote:
      isPersonMessage(e) &&
      editable &&
      !interrupt &&
      resumable &&
      Date.now() >= (queue.nextInterrupt.get(view.thread) ?? 0),
  };
}

export function projectMessages(dir: string, project: string, all: Event[], lookup: RecordLookup) {
  const archived = readConfig(dir, project).archivedAt !== undefined;
  const index = queueIndex(visible(all));
  for (const seq of legacyReservations(dir, project)) index.reserved.add(seq);
  const views = new Map<string, ThreadView>();
  function view(thread: string) {
    let v = views.get(thread);
    if (!v) {
      v = deriveThread(all, thread, lookup);
      views.set(thread, v);
    }
    return v;
  }
  function message(e: Event): QueueMessage {
    return {
      ...e,
      ...messageControl(e, index, view(e.thread!), lookup),
      ...(archived && { canWithdraw: false, canReroute: false, canPromote: false }),
    };
  }
  function messages(v: ThreadView) {
    views.set(v.thread, v);
    return {
      ...v,
      undelivered: v.undelivered.map((e) => (e.kind === "message" ? message(e) : e)),
      ...(v.notices && { notices: v.notices.map(message) }),
    };
  }
  return { view, message, messages, index };
}
