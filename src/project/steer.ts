// casm project: messages for a thread whose turn is still running. Without this they wait for the
// turn to end, so the coordinator or the person cannot steer a thread while it works.
//
// Claude and Codex take them at the next tool boundary: the hub leaves the message text in an
// inbox file, and the worker's PostToolUse hook (steer-hook.ts) claims it by renaming it and hands
// the text to the model as additional context. The hub records the claimed seqs as delivered.
// A turn that ends before any hook claims the inbox gets the messages on its next wake, as before.
// agy and OpenCode have no such hook: the hub interrupts their turn, and the next wake resumes it
// with the messages. A tainted message is never injected; it interrupts instead, so the resumed
// turn runs with the taint floor.
import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { cancel } from "../run.ts";
import { atomicWrite } from "../state.ts";
import type { SessionRecord } from "../state.ts";
import { eventBody } from "./body.ts";
import { cardsOf, visible } from "./derive.ts";
import type { ThreadView } from "./derive.ts";
import { appendEvents, COORD } from "./store.ts";
import type { Event, NewEvent } from "./store.ts";

export type SteerMode = "hook" | "interrupt";

// Which way a running turn of this agent takes new messages; null leaves them for the next wake.
export function steerMode(agent: string): SteerMode | null {
  if (agent === "claude" || agent === "codex") return "hook";
  if (agent === "agy" || agent === "opencode") return "interrupt";
  return null;
}

export function steerDir(dir: string): string {
  return join(dir, "steer");
}
const SAFE_ID = /^[A-Za-z0-9._-]+$/;
export function steerInbox(dir: string, casmId: string): string {
  if (!SAFE_ID.test(casmId)) throw new Error("unexpected casm id: " + casmId);
  return join(steerDir(dir), `${casmId}.json`);
}
const CLAIMED = /^(?<casmId>[A-Za-z0-9._-]+)\.json\.[A-Za-z0-9-]+\.claimed$/;

export type Inbox = {
  project: string;
  thread: string;
  casmId: string;
  turn: number;
  seqs: number[];
  text: string;
};

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
const hookScript = new URL("./steer-hook.ts", import.meta.url).pathname;
// The command both Claude and Codex run after each tool call. It costs a stat when nothing waits.
export function steerHookCommand(dir: string, casmId: string, node = process.execPath): string {
  const inbox = shellQuote(steerInbox(dir, casmId));
  return `[ ! -e ${inbox} ] || exec ${shellQuote(node)} ${shellQuote(hookScript)} ${inbox}`;
}

// Codex runs casm's hook only with --dangerously-bypass-hook-trust (casm's CODEX_HOME holds no
// trust record), which older releases reject as an unknown option: the help is checked once per
// installed binary and remembered in the state directory. CASM_CODEX_STEER=on|off skips the check.
function onPath(name: string, env: NodeJS.ProcessEnv): string | null {
  for (const entry of (env.PATH ?? "").split(delimiter)) {
    if (entry === "") continue;
    try {
      const path = realpathSync(join(entry, name));
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      // Keep looking.
    }
  }
  return null;
}
export function codexTakesHook(dir: string, env: NodeJS.ProcessEnv): boolean {
  if (env.CASM_CODEX_STEER === "on") return true;
  if (env.CASM_CODEX_STEER === "off") return false;
  const binary = onPath("codex", env);
  if (binary === null) return false;
  const stat = statSync(binary);
  const key = `${binary}|${stat.size}|${stat.mtimeMs}`;
  const cache = join(steerDir(dir), "codex-hook-trust.json");
  const known = readJson<{ key: string; ok: boolean }>(cache);
  if (known?.key === key) return known.ok;
  const help = spawnSync(binary, ["exec", "resume", "--help"], {
    shell: false,
    env,
    encoding: "utf8",
    timeout: 5000,
  });
  const ok = help.status === 0 && help.stdout.includes("--dangerously-bypass-hook-trust");
  mkdirSync(steerDir(dir), { recursive: true, mode: 0o700 });
  atomicWrite(cache, JSON.stringify({ key, ok }));
  return ok;
}

// The hook command for a turn of this record, or null when its agent takes none here.
export function steerHookFor(
  dir: string,
  record: Pick<SessionRecord, "agent" | "casmId" | "project">,
  env: NodeJS.ProcessEnv,
): string | null {
  if (record.project === null || steerMode(record.agent) !== "hook") return null;
  if (record.agent === "codex" && !codexTakesHook(dir, env)) return null;
  return steerHookCommand(dir, record.casmId);
}

// Messages that steer: what the person or an agent wrote to the thread, and card answers.
// Reports from linked threads keep waiting for the next wake.
function steers(event: Event): boolean {
  return event.kind === "message" || event.kind === "card.answered";
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}
function names(dir: string): string[] {
  try {
    return readdirSync(steerDir(dir));
  } catch {
    return [];
  }
}

// Claimed inboxes of this project become "delivered" events for the turn that claimed them.
export function collectClaims(dir: string, project: string): number {
  let collected = 0;
  for (const name of names(dir)) {
    if (!CLAIMED.test(name)) continue;
    const path = join(steerDir(dir), name);
    const inbox = readJson<Inbox>(path);
    if (inbox === null) {
      rmSync(path, { force: true });
      continue;
    }
    if (inbox.project !== project) continue;
    appendEvents(dir, project, (events) =>
      events.some(
        (e) =>
          e.kind === "delivered" &&
          e.casmId === inbox.casmId &&
          e.turn === inbox.turn &&
          e.steered === true &&
          JSON.stringify(e.seqs) === JSON.stringify(inbox.seqs),
      )
        ? []
        : [
            {
              kind: "delivered",
              origin: "hub",
              thread: inbox.thread,
              seqs: inbox.seqs,
              casmId: inbox.casmId,
              turn: inbox.turn,
              steered: true,
            },
          ],
    );
    rmSync(path, { force: true });
    collected += 1;
  }
  return collected;
}

// Takes back an unclaimed inbox. False when a hook claimed it first (collect it, then retry).
function retract(path: string): boolean {
  const taken = `${path}.retract`;
  try {
    renameSync(path, taken);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  rmSync(taken, { force: true });
  return true;
}

// An inbox outlives its turn when the turn ended without another tool call. The next wake carries
// those messages, so the hub takes the inbox back before any later turn's hook can read it.
export function retractStale(
  dir: string,
  project: string,
  recordOf: (casmId: string) => SessionRecord | null,
): void {
  for (const name of names(dir)) {
    if (!name.endsWith(".json") || name.includes(".json.") || name.startsWith("codex-")) continue;
    const path = join(steerDir(dir), name);
    const inbox = readJson<Inbox>(path);
    if (inbox !== null && inbox.project !== project) continue;
    const record = inbox === null ? null : recordOf(inbox.casmId);
    if (inbox !== null && record?.status === "running" && record.turns.length + 1 === inbox.turn)
      continue;
    if (!retract(path)) collectClaims(dir, project);
  }
}

function runningTurn(record: SessionRecord | null): number | null {
  return record?.status === "running" ? record.turns.length + 1 : null;
}

export async function steerRunning(
  dir: string,
  env: NodeJS.ProcessEnv,
  project: string,
  list: ThreadView[],
  all: Event[],
  recordOf: (casmId: string) => SessionRecord | null,
): Promise<void> {
  const events = visible(all);
  const cards = cardsOf(events);
  const byThread = new Map(list.map((view) => [view.thread, view]));
  for (const view of list) {
    if (view.thread === COORD || view.state !== "working") continue;
    if (view.casmId === null || view.handle === null) continue;
    const mode = steerMode(view.agent);
    if (mode === null) continue;
    const record = recordOf(view.casmId);
    const turn = runningTurn(record);
    if (turn === null) continue;
    const pending = view.undelivered.filter(steers);
    if (pending.length === 0) continue;
    const parts = pending.map((event) => eventBody(event, cards, byThread, all, null));
    const tainted = parts.some((part) => part.tainted);
    const seqs = pending.map((event) => event.seq);
    if (mode === "hook" && !tainted) {
      const path = steerInbox(dir, view.casmId);
      const current = readJson<Inbox>(path);
      if (current !== null && JSON.stringify(current.seqs) === JSON.stringify(seqs)) continue;
      const inbox: Inbox = {
        project,
        thread: view.thread,
        casmId: view.casmId,
        turn,
        seqs,
        text: [
          `[casm hub] 作業中のこのターンへ届いた新しい指示（${pending.length} 件）。今の作業より優先して読み、方針を合わせること。`,
          ...parts.map((part) => part.text),
        ].join("\n\n"),
      };
      mkdirSync(steerDir(dir), { recursive: true, mode: 0o700 });
      atomicWrite(path, JSON.stringify(inbox));
      continue;
    }
    const interrupt: NewEvent = {
      kind: "thread.interrupt",
      origin: "hub",
      thread: view.thread,
      casmId: view.casmId,
      turn,
      seqs,
      reason: tainted ? "tainted" : "no hook",
    };
    appendEvents(dir, project, (latest) =>
      latest.some(
        (e) => e.kind === "thread.interrupt" && e.casmId === view.casmId && e.turn === turn,
      )
        ? []
        : [interrupt],
    );
    await cancel(view.handle, env, dir, { interrupted: true, turn });
  }
}

// The steered text for a thread's view, without the hook (tests and the web view read this).
export function inboxOf(dir: string, casmId: string): Inbox | null {
  return readJson<Inbox>(steerInbox(dir, casmId));
}
