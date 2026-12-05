// casm project: the supervisor turns a finished turn's "@casm" lines into ledger events before it
// saves the record as finished, so the ledger never lags a finished turn even without a hub.
import { errorMessage } from "../state.ts";
import type { SessionRecord } from "../state.ts";
import { currentSession } from "./derive.ts";
import { read } from "./protocol.ts";
import type { Budget, Proto } from "./protocol.ts";
import { appendEvents, COORD, readConfig } from "./store.ts";
import type { Event, NewEvent } from "./store.ts";

export type IngestResult = { result: string | null; note: string | null; ok: boolean };
type Context = {
  record: SessionRecord;
  turn: number;
  tainted: boolean;
  agents: string[];
};
// Stage-2 kinds map themselves here (plan-3).
type Mapper = (proto: Proto, context: Context, events: Event[]) => NewEvent | string;
const mappers: Record<string, Mapper> = {};
export function registerMapper(kind: string, mapper: Mapper): void {
  mappers[kind] = mapper;
}
function base(context: Context): Record<string, unknown> {
  return {
    thread: context.record.project!.thread,
    turn: context.turn,
    casmId: context.record.casmId,
  };
}
function threadExists(events: Event[], thread: string): string | null {
  if (!events.some((e) => e.kind === "thread.created" && e.thread === thread))
    return "unknown thread";
  if (
    events.some(
      (e) => e.thread === thread && (e.kind === "thread.closed" || e.kind === "thread.failed"),
    )
  )
    return "thread is done or failed";
  return null;
}
function toEvent(proto: Proto, context: Context, events: Event[]): NewEvent | string {
  const { kind, ...fields } = proto;
  const common = { origin: "agent" as const, ...base(context), tainted: context.tainted };
  if (Object.hasOwn(mappers, kind)) return mappers[kind]!(proto, context, events);
  switch (kind) {
    case "post":
    case "progress":
    case "ask":
    case "state":
    case "reply":
      return { kind, ...common, ...fields };
    case "thread.new":
      if (!context.agents.includes(fields.agent as string)) return "agent not allowed";
      return {
        kind: "thread.requested",
        ...common,
        thread: COORD,
        agent: fields.agent,
        title: fields.title,
        brief: fields.brief,
        mode: fields.mode ?? "worktree",
      };
    case "thread.send": {
      const problem = threadExists(events, fields.thread as string);
      if (problem !== null) return problem;
      return {
        kind: "message",
        origin: "agent",
        thread: fields.thread as string,
        text: fields.text,
        from: COORD,
        tainted: context.tainted,
      };
    }
    default:
      return "unknown kind";
  }
}

// text is the turn's result; the returned result has the "@casm" lines removed when the ledger
// took them, and is unchanged (with a note) when it could not be written.
export function ingestTurn(
  dir: string,
  record: SessionRecord,
  text: string | null,
  status: "done" | "failed",
  reason: string | null,
  tainted: boolean,
  budget: Budget = { lines: 0, bytes: 0 },
): IngestResult {
  const binding = record.project!;
  const role = binding.role;
  const parsed = read(text ?? "", role, budget);
  const turn = record.turns.length + 1;
  try {
    const config = readConfig(dir, binding.name);
    appendEvents(dir, binding.name, (events) => {
      const context: Context = { record, turn, tainted, agents: config.agents };
      const session = currentSession(events, binding.thread);
      if (session === null || session.casmId !== record.casmId) {
        return parsed.seen.map((line) => ({
          kind: "protocol.rejected",
          origin: "agent",
          ...base(context),
          reason: "stale session",
          bytes: Buffer.byteLength(line, "utf8"),
        }));
      }
      const out: NewEvent[] = [];
      for (const proto of parsed.events) {
        const line = `@casm ${JSON.stringify(proto)}`;
        const event = toEvent(proto, context, events);
        if (typeof event === "string")
          out.push({
            kind: "protocol.rejected",
            origin: "agent",
            ...base(context),
            reason: event,
            bytes: Buffer.byteLength(line, "utf8"),
          });
        else out.push(event);
      }
      for (const rejection of parsed.rejected)
        out.push({ kind: "protocol.rejected", origin: "agent", ...base(context), ...rejection });
      out.push({
        kind: "turn.finished",
        origin: "hub",
        ...base(context),
        status,
        ...(reason === null ? {} : { reason: reason.slice(0, 500) }),
        tainted,
      });
      return out;
    });
    return { result: text === null ? null : parsed.rest, note: null, ok: true };
  } catch (error) {
    return {
      result: text,
      note: `project ingest failed: ${errorMessage(error as Error)}`.slice(0, 500),
      ok: false,
    };
  }
}
