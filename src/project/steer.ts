import { steerDir, steerInbox, CLAIMED, names, readJson, type Inbox } from "./steer-inbox.ts";
export { steerDir, steerInbox, type Inbox } from "./steer-inbox.ts";
// casm project: messages for a thread whose turn is still running. Without this they wait for the
// turn to end, so the coordinator or the person cannot steer a thread while it works.
//
// Claude and Codex take them at the next tool boundary: the hub leaves the message text in an
// inbox file, and the worker's PostToolUse hook (steer-hook.ts) claims it by renaming it and hands
// the text to the model as additional context. The hub records the claimed seqs as delivered.
// A turn that ends before any hook claims the inbox gets the messages on its next wake, as before.
// agy and OpenCode have no such hook: the hub interrupts their turn, and the next wake resumes it
// with the messages. Claimed hooks carry provenance into subsequent worker output.
import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { claimDelivery, finishClaim, reserveInterrupt } from "./queue-control.ts";
import { queueIndex } from "./queue-state.ts";
import { cancel } from "../run.ts";
import { atomicWrite } from "../state.ts";
import type { SessionRecord } from "../state.ts";
import { eventBody } from "./body.ts";
import { cardsOf, visible } from "./derive.ts";
import type { ThreadView } from "./derive.ts";
import { append, appendEvents, COORD, readEvents } from "./store.ts";
import type { Event } from "./store.ts";

export type SteerMode = "hook" | "interrupt";

// Which way a running turn of this agent takes new messages; null leaves them for the next wake.
export function steerMode(agent: string): SteerMode | null {
  if (agent === "claude" || agent === "codex") return "hook";
  if (agent === "agy" || agent === "opencode") return "interrupt";
  return null;
}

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
              ...(inbox.tainted && { tainted: true, taintSource: "inherited" }),
              ...(inbox.claim !== undefined && { claim: inbox.claim }),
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
  // If publication never happened, or the inbox outlived the turn, release the reservation.
  // Check the live name first: if a hook won rename(), its .claimed file is now collectable.
  for (const claim of queueIndex(visible(readEvents(dir, project))).claims.values()) {
    if (!claim.hook || inboxOf(dir, String(claim.casmId))?.claim === claim.seq) continue;
    collectClaims(dir, project);
    appendEvents(dir, project, (events) =>
      queueIndex(visible(events)).claims.has(claim.seq) ? [finishClaim(claim, false)] : [],
    );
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

    const record = recordOf(view.casmId);
    const turn = runningTurn(record);
    if (turn === null) continue;
    let pending = view.undelivered.filter(steers);
    if (pending.length === 0) continue;
    if (pending.some((e) => e.interrupt === true)) {
      if (reserveInterrupt(dir, project, view, turn))
        await cancel(view.handle, env, dir, { interrupted: true, turn });
      continue;
    }
    if (mode === null) continue;
    // Read decisions take effect only on launch. Hooks also have to wait for attachments.
    const barrier = pending.findIndex(
      (e) => e.readAction !== undefined || (mode === "hook" && e.attachments?.length),
    );
    if (barrier === 0) continue;
    if (barrier > 0) pending = pending.slice(0, barrier);
    const parts = pending.map((event) => eventBody(event, cards, byThread, all, null));
    const tainted = parts.some((part) => part.tainted);
    const seqs = pending.map((event) => event.seq);
    if (mode === "hook") {
      const path = steerInbox(dir, view.casmId);
      const current = readJson<Inbox>(path);
      if (current !== null) continue;
      if (view.agent === "codex" && !codexTakesHook(dir, env)) continue;
      const claim = claimDelivery(dir, project, view, pending, {
        casmId: view.casmId,
        turn,
        hook: true,
      });
      if (!claim) continue;
      const inbox: Inbox = {
        claim: claim.seq,
        project,
        thread: view.thread,
        casmId: view.casmId,
        turn,
        seqs,
        tainted,
        text: [
          `[casm hub] 作業中のこのターンへ届いた新しい指示（${pending.length} 件）。今の作業より優先して読み、方針を合わせること。`,
          ...parts.map((part) => part.text),
        ].join("\n\n"),
      };
      mkdirSync(steerDir(dir), { recursive: true, mode: 0o700 });
      try {
        atomicWrite(path, JSON.stringify(inbox));
      } catch (error) {
        append(dir, project, finishClaim(claim, false));
        throw error;
      }
      continue;
    }
    if (reserveInterrupt(dir, project, view, turn, { seqs, reason: "no hook" }))
      await cancel(view.handle, env, dir, { interrupted: true, turn });
  }
}

// The steered text for a thread's view, without the hook (tests and the web view read this).
export function inboxOf(dir: string, casmId: string): Inbox | null {
  return readJson<Inbox>(steerInbox(dir, casmId));
}
