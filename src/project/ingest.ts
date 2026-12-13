// casm project: the supervisor turns a worker's "@casm" lines into ledger events. Lines are read
// while the turn runs (stage 2) and again from the final result; a line already taken live is
// skipped at the end. The final read happens before the record is saved as finished, so the
// ledger never lags a finished turn even without a hub.
import { readOperation } from "./shared-read.ts";
import { queueOperation, queueAction } from "./reroute.ts";
import { approvedDelivery } from "./delivery-state.ts";
import { join } from "node:path";
import { CLAIMED, names, readJson, steerDir, type Inbox } from "./steer-inbox.ts";
import { errorMessage } from "../state.ts";
import type { SessionRecord } from "../state.ts";
import { failedTurnProblem, recordLookup } from "./thread.ts";
import { currentSession, deriveThread } from "./derive.ts";
import { putFromBranch, snapshotAttachments } from "./files.ts";
import { PREFIX, read, splitLines } from "./protocol.ts";
import type { Budget, Proto } from "./protocol.ts";
import { appendEvents, COORD, readConfig } from "./store.ts";
import type { Event, NewEvent } from "./store.ts";

export type IngestResult = { result: string | null; note: string | null; ok: boolean };
// Lines (trimmed) already taken during the turn, with how many times each was seen.
// Valid puts reserve their budget live, even when absent from the final result.
export type LiveLines = Map<string, number> & { deferred?: Proto[] };
type Context = {
  dir: string;
  record: SessionRecord;
  turn: number;
  tainted: boolean;
  taintSource: "direct" | "inherited" | null;
  agents: string[];
};
function base(context: Context): Record<string, unknown> {
  return {
    thread: context.record.project!.thread,
    turn: context.turn,
    casmId: context.record.casmId,
  };
}
function threadProblem(events: Event[], thread: string, dependency = false): string | null {
  if (!events.some((e) => e.kind === "thread.created" && e.thread === thread))
    return "unknown thread";
  if (
    events.some(
      (e) =>
        e.thread === thread &&
        (e.kind === "thread.failed" || (!dependency && e.kind === "thread.closed")),
    )
  )
    return "thread is done or failed";
  return null;
}
function linked(events: Event[], a: string, b: string): boolean {
  return events.some(
    (e) =>
      e.kind === "thread.linked" && ((e.from === a && e.to === b) || (e.from === b && e.to === a)),
  );
}
function toEvent(proto: Proto, context: Context, events: Event[]): NewEvent | string {
  const { kind, ...fields } = proto;
  const common = {
    origin: "agent" as const,
    ...base(context),
    tainted: context.tainted,
    taintSource: context.taintSource,
  };
  const self = context.record.project!.thread;
  switch (kind) {
    case "post":
    case "progress":
    case "ask":
    case "state":
    case "handoff":
      return { kind, ...common, ...fields };
    case "reply":
      if (fields.replyTo !== undefined && !events.some((e) => e.seq === fields.replyTo))
        return "unknown replyTo";
      return { kind, ...common, ...fields };
    case "thread.new": {
      const agent = fields.agent as string;
      if (agent === "auto") {
        if (fields.work === undefined || fields.size === undefined)
          return "auto needs work and size";
      } else if (!context.agents.includes(agent)) return "agent not allowed";
      const after = (fields.after as string[] | undefined) ?? [];
      for (const id of after) {
        const problem = threadProblem(events, id, true);
        if (problem !== null) return `after: ${problem}`;
      }
      return {
        kind: "thread.requested",
        ...common,
        // Reports inform this turn but are not themselves part of a new brief.
        // Keep this context for the cloud gate, including automatic routing.
        ...(context.taintSource === "inherited" && {
          externalContext: true,
          tainted: false,
          taintSource: null,
        }),
        thread: COORD,
        agent,
        title: fields.title,
        brief: fields.brief,
        mode: fields.mode ?? "worktree",
        ...(after.length === 0 ? {} : { after }),
        ...(fields.work === undefined ? {} : { workKind: fields.work }),
        ...(fields.size === undefined ? {} : { size: fields.size }),
        ...(fields.model === undefined ? {} : { model: fields.model }),
        ...(fields.effort === undefined ? {} : { effort: fields.effort }),
      };
    }
    case "thread.reviewed": {
      const thread = String(fields.thread);
      const problem = threadProblem(events, thread);
      if (problem) return problem;
      const view = deriveThread(events, thread, recordLookup(context.dir));
      if (!view.delivery?.head || fields.head !== view.delivery.head) return "stale review head";
      if (
        !["review", "integrated", "stopped"].includes(view.delivery.stage) ||
        ["working", "waiting", "failed", "blocked"].includes(view.state)
      )
        return "thread not ready";
      return {
        kind,
        origin: "agent",
        thread,
        from: COORD,
        casmId: context.record.casmId,
        turn: context.turn,
        head: fields.head,
        checks: fields.checks,
      };
    }
    case "thread.send": {
      if (approvedDelivery(events, String(fields.thread)))
        return "納品中です。別スレッドを起票してください";
      const problem = threadProblem(events, fields.thread as string);
      if (problem !== null) return problem;
      const lookup = recordLookup(context.dir);
      const view = deriveThread(events, String(fields.thread), lookup);
      if (view.state === "failed") {
        const reason = failedTurnProblem(events, view, view.casmId ? lookup(view.casmId) : null);
        if (reason) return reason;
      }
      return {
        kind: "message",
        origin: "agent",
        thread: fields.thread as string,
        text: fields.text,
        from: COORD,
        taintSource: context.taintSource === "direct" ? "inherited" : null,
        tainted: context.taintSource === "direct",
      };
    }
    case "send": {
      const to = fields.to as string;
      if (approvedDelivery(events, to))
        return "納品中です。調整役に別スレッドの起票を依頼してください";
      if (to === self) return "send to self";
      const problem = threadProblem(events, to);
      if (problem !== null) return problem;
      if (!linked(events, self, to)) return "no link to that thread";
      return {
        kind: "message",
        origin: "agent",
        thread: to,
        text: fields.text,
        from: self,
        taintSource: context.tainted ? "inherited" : null,
        tainted: context.tainted,
      };
    }
    case "memory.propose":
      return { kind: "memory.proposed", ...common, ...fields };
    case "memory.accept": {
      const proposal = events.find(
        (e) => e.seq === fields.proposal && e.kind === "memory.proposed",
      );
      if (proposal === undefined) return "unknown proposal";
      return { kind: "memory.accepted", ...common, proposal: fields.proposal };
    }
    case "file.put":
      return putFromBranch(
        context.dir,
        context.record,
        fields.path as string,
        fields.from as string,
        context.tainted,
      );
    default:
      return "unknown kind";
  }
}
function rejection(context: Context, reason: string, bytes: number): NewEvent {
  return { kind: "protocol.rejected", origin: "agent", ...base(context), reason, bytes };
}
function stale(events: Event[], record: SessionRecord): boolean {
  const session = currentSession(events, record.project!.thread);
  return session === null || session.casmId !== record.casmId;
}
// Under the ledger lock, a hook that handed off its text is either still claimed
// on disk or already recorded as delivered. An untouched inbox does not count.
function inheritHook(context: Context, events: Event[]) {
  if (context.tainted || context.record.project!.role === "coordinator") return;
  const {
    dir,
    record: { casmId },
    turn,
  } = context;
  if (
    events.some(
      (e) =>
        e.kind === "delivered" &&
        e.steered &&
        e.casmId === casmId &&
        e.turn === turn &&
        e.tainted === true,
    ) ||
    names(dir).some((name) => {
      if (CLAIMED.exec(name)?.groups?.casmId !== casmId) return false;
      const inbox = readJson<Inbox>(join(steerDir(dir), name));
      return inbox?.turn === turn && inbox.tainted;
    })
  ) {
    context.tainted = true;
    context.taintSource = "inherited";
  }
}
function eventsFor(
  context: Context,
  events: Event[],
  parsed: ReturnType<typeof read>,
  defer?: Proto[],
): NewEvent[] {
  if (stale(events, context.record))
    return parsed.seen.map((line) =>
      rejection(context, "stale session", Buffer.byteLength(line, "utf8")),
    );
  inheritHook(context, events);
  const out: NewEvent[] = [];
  for (const proto of parsed.events) {
    if (proto.kind.startsWith("read.")) {
      const binding = context.record.project!;
      const result = readOperation(context.dir, binding.name, binding.thread, proto, events, out);
      out.push(
        typeof result === "string"
          ? rejection(context, result, Buffer.byteLength(PREFIX + JSON.stringify(proto)))
          : { ...result, casmId: context.record.casmId, turn: context.turn },
      );
      continue;
    }
    if (defer && proto.kind === "file.put") {
      defer.push(proto);
      continue;
    }
    if (proto.kind === "message.reroute" || proto.kind === "message.withdraw") {
      try {
        const input = queueAction(
          proto.kind === "message.reroute" ? "reroute" : "withdraw",
          proto.seqs,
          proto.waitDelivery,
        );
        if (out.some((e) => Array.isArray(e.seqs) && e.seqs.some((n) => input.seqs.includes(n))))
          throw new Error("duplicate message control");
        out.push(
          queueOperation(
            context.dir,
            context.record.project!.name,
            events,
            String(proto.thread),
            input,
            {
              origin: "agent",
              casmId: context.record.casmId,
              turn: context.turn,
              tainted: context.tainted,
            },
          ),
        );
      } catch (error) {
        out.push(
          rejection(
            context,
            errorMessage(error as Error),
            Buffer.byteLength(PREFIX + JSON.stringify(proto)),
          ),
        );
      }
      continue;
    }
    let event = toEvent(proto, context, events);
    if (typeof event !== "string" && Array.isArray(proto.files) && proto.files.length) {
      try {
        event.attachments = snapshotAttachments(
          context.dir,
          context.record.project!.name,
          proto.files,
          "shelf",
        );
        event.tainted = true;
        event.taintSource = "inherited";
      } catch (error) {
        event = errorMessage(error as Error);
      }
    }
    if (typeof event === "string")
      out.push(
        rejection(context, event, Buffer.byteLength(`${PREFIX}${JSON.stringify(proto)}`, "utf8")),
      );
    else out.push(event);
  }
  for (const rejected of parsed.rejected)
    out.push(rejection(context, rejected.reason, rejected.bytes));
  return out;
}
function contextOf(
  dir: string,
  record: SessionRecord,
  tainted: boolean,
  direct = tainted,
): Context {
  const config = readConfig(dir, record.project!.name);
  return {
    dir,
    record,
    turn: record.turns.length + 1,
    tainted,
    taintSource: direct ? "direct" : tainted ? "inherited" : null,
    agents: config.agents,
  };
}

// Lines seen while the turn runs. Returns whether the ledger took them; on failure the lines stay
// for the final read, which reports the failure.
export function ingestLive(
  dir: string,
  record: SessionRecord,
  text: string,
  tainted: boolean,
  budget: Budget,
  live: LiveLines,
  direct = tainted,
): boolean {
  const candidates = splitLines(text)
    .map((line) => line.trim())
    .filter((line) => line.startsWith(PREFIX));
  if (candidates.length === 0) return true;
  try {
    const context = contextOf(dir, record, tainted, direct);
    const trial = { ...budget };
    const parsed = read(candidates.join("\n"), record.project!.role, trial);
    const deferred: Proto[] = [];
    appendEvents(dir, record.project!.name, (events) =>
      eventsFor(context, events, parsed, deferred),
    );
    if (deferred.length) (live.deferred ??= []).push(...deferred);
    budget.lines = trial.lines;
    budget.bytes = trial.bytes;
    for (const line of candidates) live.set(line, (live.get(line) ?? 0) + 1);
    return true;
  } catch {
    return false;
  }
}
// Removes the candidate lines already taken live (each occurrence once).
function withoutLive(text: string, live: LiveLines): string {
  const left = new Map(live);
  return splitLines(text)
    .filter((raw) => {
      const line = raw.trim();
      const count = left.get(line) ?? 0;
      if (!line.startsWith(PREFIX) || count === 0) return true;
      left.set(line, count - 1);
      return false;
    })
    .join("\n");
}

export function ingestTurn(
  dir: string,
  record: SessionRecord,
  text: string | null,
  status: "done" | "failed" | "interrupted",
  reason: string | null,
  tainted: boolean,
  options: {
    direct?: boolean;
    inherited?: boolean;
    budget?: Budget;
    live?: LiveLines;
    usage?: { contextTokens: number } | null;
  } = {},
): IngestResult {
  const binding = record.project!;
  const remaining =
    status === "interrupted" ? "" : withoutLive(text ?? "", options.live ?? new Map());
  const parsed = read(remaining, binding.role, options.budget ?? { lines: 0, bytes: 0 });
  // After snapshot, replay validated puts with the final taint and session checks.
  // withoutLive removed any echoes, and read already charged the live budget.
  const deferred = options.live?.deferred;
  if (status !== "interrupted" && deferred) {
    parsed.events.unshift(...deferred);
    parsed.seen.unshift(...deferred.map((proto) => PREFIX + JSON.stringify(proto)));
  }
  try {
    const context = contextOf(dir, record, tainted, options.direct);
    appendEvents(dir, binding.name, (events) => {
      if (stale(events, record)) return eventsFor(context, events, parsed);
      return [
        ...eventsFor(context, events, parsed),
        {
          kind: "turn.finished",
          origin: "hub",
          ...base(context),
          status,
          ...(reason === null ? {} : { reason: reason.slice(0, 500) }),
          ...(options.usage ? { usage: options.usage } : {}),
          tainted: context.tainted,
          taintSource: context.taintSource,
          ...(options.inherited && { inherited: true }),
        },
      ];
    });
    return {
      result: text === null || status === "interrupted" ? null : parsed.rest,
      note: null,
      ok: true,
    };
  } catch (error) {
    return {
      result: text,
      note: `project ingest failed: ${errorMessage(error as Error)}`.slice(0, 500),
      ok: false,
    };
  }
}
