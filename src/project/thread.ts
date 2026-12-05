// casm project: creating a thread (a casm worker bound to the project) and reading thread state.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { getAdapter } from "../adapters/index.ts";
import type { Agent } from "../handle.ts";
import { refreshRecord, start, validateEffort } from "../run.ts";
import { errorMessage, failure, firstLineOfPrompt, isMissing, readRecord } from "../state.ts";
import type { Failure, SessionRecord } from "../state.ts";
import type { WorkerMode } from "../worktree.ts";
import { deriveAll, deriveThread } from "./derive.ts";
import type { RecordLookup, ThreadView } from "./derive.ts";
import { append, appendEvents, COORD, overlapsState, readConfig, readEvents } from "./store.ts";
import type { Event, NewEvent, Origin } from "./store.ts";

export function recordLookup(dir: string): RecordLookup {
  const cache = new Map<string, SessionRecord | null>();
  return (casmId) => {
    if (cache.has(casmId)) return cache.get(casmId)!;
    let record: SessionRecord | null;
    try {
      record = refreshRecord(dir, readRecord(dir, casmId));
    } catch (error) {
      if (!isMissing(error as NodeJS.ErrnoException)) throw error;
      record = null;
    }
    cache.set(casmId, record);
    return record;
  };
}
export function threadView(dir: string, project: string, thread: string): ThreadView {
  const events = readEvents(dir, project);
  if (thread !== COORD && !events.some((e) => e.kind === "thread.created" && e.thread === thread))
    throw failure(2, `Thread not found: ${thread}`);
  return deriveThread(events, thread, recordLookup(dir));
}
export function allThreads(dir: string, project: string): ThreadView[] {
  return deriveAll(readEvents(dir, project), recordLookup(dir));
}

export type NewThreadOptions = {
  project: string;
  agent: string;
  brief: string;
  title?: string;
  mode?: WorkerMode;
  cwd?: string;
  model?: string;
  effort?: string;
  origin: Origin;
  from?: string;
  requestSeq?: number;
  after?: string[];
  // The coordinator is the reserved thread coord; everything else gets a fresh t-<hex> id.
  role?: "thread" | "coordinator";
  tainted?: boolean;
};
function freshId(events: Event[]): string {
  for (;;) {
    const id = `t-${randomBytes(4).toString("hex")}`;
    if (!events.some((e) => e.thread === id)) return id;
  }
}
export async function newThread(
  dir: string,
  env: NodeJS.ProcessEnv,
  options: NewThreadOptions,
): Promise<{ thread: string; handle: string; casmId: string; state: "working" | "failed" }> {
  const config = readConfig(dir, options.project);
  const adapter = getAdapter(options.agent);
  validateEffort(adapter, options.effort);
  const cwd = options.cwd ?? config.repo;
  if (overlapsState(dir, cwd))
    throw failure(2, `--cwd must not contain or lie inside the casm state directory: ${cwd}`);
  const role = options.role ?? "thread";
  const casmId = randomUUID();
  const handle = `${options.agent}:casm-${casmId}`;
  const mode: WorkerMode = role === "coordinator" ? "read-only" : (options.mode ?? "worktree");
  let thread = COORD;
  appendEvents(dir, options.project, (events) => {
    if (role === "thread") thread = freshId(events);
    else if (events.some((e) => e.kind === "thread.created" && e.thread === COORD))
      throw failure(2, "The coordinator already exists; use coordinator renew");
    const created: NewEvent = {
      kind: "thread.created",
      origin: options.origin,
      thread,
      title: options.title ?? firstLineOfPrompt(options.brief, 80),
      agent: options.agent,
      handle,
      casmId,
      mode,
      role,
      briefSha256: createHash("sha256").update(options.brief, "utf8").digest("hex"),
      briefHead: firstLineOfPrompt(options.brief.replace(/\n/g, " "), 2048),
      ...(options.from === undefined ? {} : { from: options.from }),
      ...(options.requestSeq === undefined ? {} : { requestSeq: options.requestSeq }),
      ...(options.after === undefined || options.after.length === 0
        ? {}
        : { after: options.after }),
    };
    return [created];
  });
  try {
    await start(
      {
        agent: options.agent as Agent,
        prompt: options.brief,
        mode,
        cwd,
        background: true,
        casmId,
        project: { name: options.project, thread, role },
        ...(options.model === undefined ? {} : { model: options.model }),
        ...(options.effort === undefined ? {} : { effort: options.effort }),
      },
      env,
      dir,
    );
  } catch (error) {
    if (role === "coordinator")
      append(dir, options.project, {
        kind: "coordinator.failed",
        origin: "hub",
        reason: errorMessage(error as Error).slice(0, 500),
      });
    else
      append(dir, options.project, {
        kind: "thread.failed",
        origin: "hub",
        thread,
        reason: errorMessage(error as Error).slice(0, 500),
      });
    throw Object.assign(error as Error, { exitCode: 1 }) as Failure;
  }
  return { thread, handle, casmId, state: "working" };
}
