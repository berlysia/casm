import { join } from "node:path";
import { failure } from "../state.ts";
import { eventBody, quote } from "./body.ts";
import { deriveThread, visible } from "./derive.ts";
import type { Proof } from "./human.ts";
import { queueIndex } from "./queue-state.ts";
import { messageControl } from "./queue-view.ts";
import { CLAIMED, names, readJson, retract, steerDir, type Inbox } from "./steer-inbox.ts";
import { appendEvents, COORD, readConfig, type Event, type NewEvent } from "./store.ts";
import { recordLookup } from "./thread.ts";
import type { QueueAction } from "./types.ts";

export function queueAction(action: unknown, seqs: unknown, waitDelivery?: unknown): QueueAction {
  if (
    (action !== "withdraw" && action !== "reroute") ||
    !Array.isArray(seqs) ||
    !seqs.length ||
    seqs.some((n) => !Number.isSafeInteger(n) || n < 1) ||
    new Set(seqs).size !== seqs.length ||
    (waitDelivery !== undefined && (action !== "reroute" || typeof waitDelivery !== "boolean"))
  )
    throw failure(2, "Invalid queue action, seqs or waitDelivery");
  return { action, seqs, ...(action === "reroute" && { waitDelivery: waitDelivery !== false }) };
}

// Under the ledger lock, a hook can still win rename(). Scan receipts after the live
// names. A reserved launch (including a not-yet-published hook) is never taken over.
function reclaim(dir: string, project: string, selected: Set<number>) {
  for (const claimed of [false, true]) {
    for (const name of names(dir)) {
      if (!(claimed ? CLAIMED.test(name) : name.endsWith(".json"))) continue;
      const path = join(steerDir(dir), name);
      const inbox = readJson<Inbox>(path);
      if (inbox?.project !== project || !inbox.seqs.some((n) => selected.has(n))) continue;
      if (claimed || inbox.claim !== undefined || !retract(path))
        throw failure(4, "Queue conflict: hook");
    }
  }
}

type Actor =
  | { origin: "human"; proof: Proof }
  | { origin: "agent"; casmId: string; turn: number; tainted: boolean };

// One durable record both removes the originals from delivery and requests their
// replacement. Its own seq is the requestSeq used for idempotent hub launches.
export function queueOperation(
  dir: string,
  project: string,
  all: Event[],
  thread: string,
  input: QueueAction,
  actor: Actor,
): NewEvent {
  const { action, seqs, waitDelivery } = queueAction(input.action, input.seqs, input.waitDelivery);
  const events = visible(all);
  const lookup = recordLookup(dir);
  const view = deriveThread(events, thread, lookup);
  const queue = queueIndex(events);
  const selected = new Set(seqs);
  const messages = view.undelivered
    .concat(view.notices ?? [])
    .filter((e) => selected.has(e.seq))
    .sort((a, b) => a.seq - b.seq);
  if (
    messages.length !== selected.size ||
    messages.some(
      (e) =>
        e.kind !== "message" ||
        e.thread !== thread ||
        !messageControl(e, queue, view, lookup)[
          action === "reroute" ? "canReroute" : "canWithdraw"
        ] ||
        (actor.origin === "agent" &&
          (e.origin !== "agent" || e.from !== COORD || e.vouched === true)),
    )
  )
    throw failure(4, "Queue conflict: unavailable message or wrong sender");
  const common = {
    thread,
    seqs: messages.map((e) => e.seq),
    ...(actor.origin === "agent"
      ? { origin: actor.origin, from: COORD, casmId: actor.casmId, turn: actor.turn }
      : { origin: actor.origin, ...actor.proof }),
  };
  if (action === "withdraw") {
    reclaim(dir, project, selected);
    return { ...common, kind: "message.withdrawn", about: messages[0]!.seq };
  }
  const config = readConfig(dir, project);
  const agent = view.agent || config.coordinator;
  if (!config.agents.some((a) => a === agent))
    throw failure(4, "移送先の agent が許可されていません");
  const source = events.find((e) => e.seq === view.createdSeq);
  const wait =
    waitDelivery === true &&
    thread !== COORD &&
    source?.mode !== "read-only" &&
    source?.mode !== "in-place";
  const rendered = messages.map((e) => eventBody(e, new Map(), new Map(), events));
  const attachments = messages.flatMap((e) => e.attachments ?? []);
  const request: NewEvent = {
    ...common,
    kind: "message.rerouted",
    // The hold is read from the source when the new thread is created (inheritHold).
    agent,
    mode: source?.mode === "read-only" ? "read-only" : "worktree",
    title: ("続き｜" + view.title).slice(0, 80),
    waitDelivery: wait,
    after: wait ? [thread] : [],
    sourceTitle: view.title,
    branch: view.branch,
    head: view.delivery?.head ?? null,
    targetRef: view.targetRef,
    senders: messages.map((e) => ({
      seq: e.seq,
      origin: e.origin,
      from: e.from,
      vouched: e.vouched,
    })),
    brief: [
      "[casm hub] 別スレッドから移した未配達の入力を扱ってください。元の作業は引き継がず、各発言の送り手と権限を守ってください。",
      quote(
        [thread, view.title, view.branch, view.delivery?.head, view.targetRef]
          .filter(Boolean)
          .join(" / "),
      ),
      ...rendered.map((part) => part.text),
    ].join("\n\n"),
    ...(attachments.length && { attachments }),
    tainted: rendered.some((part) => part.tainted) || (actor.origin === "agent" && actor.tainted),
  };
  reclaim(dir, project, selected);
  return request;
}

export function controlQueue(
  dir: string,
  project: string,
  thread: string,
  input: QueueAction,
  proof: Proof,
  projectId?: string,
) {
  if (proof.assurance !== "tty" && proof.assurance !== "passkey")
    throw failure(13, "Human approval required");
  const event = appendEvents(dir, project, (events) => {
    if (projectId !== undefined && readConfig(dir, project).projectId !== projectId)
      throw failure(4, "Project changed");
    return [queueOperation(dir, project, events, thread, input, { origin: "human", proof })];
  })[0]!;
  return {
    thread,
    seqs: event.seqs as number[],
    operationSeq: event.seq,
    requestSeq: event.kind === "message.rerouted" ? event.seq : null,
    waitDelivery: event.waitDelivery === true,
  };
}
