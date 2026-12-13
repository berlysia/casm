// casm follow: tell the agent that asked a project for work when something comes back, so it does
// not have to poll the inbox. Each event that wants the caller (the coordinator's reply, an open
// card, a thread that is ready for review, failed, paused or blocked, a stopped coordinator)
// becomes one JSON line on stdout. With --once the command waits for the first batch and exits,
// which suits a background shell that wakes the caller when it ends; without it the lines keep
// coming, one per event, which suits a tool that streams a process's output to the caller.
import { statSync } from "node:fs";
import { join } from "node:path";
import { sleep } from "../proc.ts";
import { cardsOf, deriveAll, isOpen, visible } from "./derive.ts";
import type { ThreadView } from "./derive.ts";
import { COORD, projectPath, readConfig, readEvents } from "./store.ts";
import type { Event } from "./store.ts";
import { recordLookup } from "./thread.ts";
import { threadDisplay } from "./thread-state.ts";
import { isHubRunning } from "./watch.ts";

export type FollowItem =
  | { seq: number; at: string; kind: "reply"; thread: typeof COORD; text: string; tainted: boolean }
  | {
      seq: number;
      at: string;
      kind: "card";
      card: string;
      thread: string;
      title: string;
      question: string;
      options: { number: number; label: string; consequence: string }[];
      recommended: number | null;
      answer: string;
    }
  | {
      seq: number;
      at: string;
      kind: "thread";
      thread: string;
      title: string;
      state: string;
      reason: string | null;
      lastPost: string | null;
      branch: string | null;
    }
  | {
      seq: number;
      at: string;
      kind: "coordinator";
      state: "paused" | "failed";
      reason: string | null;
    };

// Report only actionable stops. Cards have their own events.
const THREAD_STATES: ReadonlySet<string> = new Set(["review_ready", "failed", "paused", "blocked"]);

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

// The events after `after` that the caller should hear about, oldest first.
export function pickForCaller(
  project: string,
  events: Event[],
  threads: ThreadView[],
  after: number,
): FollowItem[] {
  const byThread = new Map(threads.map((view) => [view.thread, view]));
  const cards = cardsOf(events);
  const items: FollowItem[] = [];
  for (const e of visible(events)) {
    if (e.seq <= after) continue;
    if (e.kind === "reply" && e.thread === COORD && e.origin !== "human") {
      items.push({
        seq: e.seq,
        at: e.at,
        kind: "reply",
        thread: COORD,
        text: text(e.text) ?? "",
        tainted: e.tainted === true,
      });
    } else if (e.kind === "ask" && typeof e.thread === "string") {
      const card = cards.get(`c-${e.seq}`);
      // Answered or moved past while nobody was following: nothing is left to do about it.
      if (card === undefined || !isOpen(card)) continue;
      items.push({
        seq: e.seq,
        at: e.at,
        kind: "card",
        card: card.card,
        thread: card.thread,
        title: byThread.get(card.thread)?.title ?? card.thread,
        question: card.question,
        options: card.options.map((option, index) => ({
          number: index + 1,
          label: option.label,
          consequence: option.consequence,
        })),
        recommended: card.recommended === null ? null : card.recommended + 1,
        answer: `casm answer ${project} ${card.card} <number>`,
      });
    } else if (
      e.kind === "report" &&
      typeof e.about === "string" &&
      typeof e.state === "string" &&
      THREAD_STATES.has(e.state) &&
      !(e.state === "blocked" && typeof e.card === "string")
    ) {
      const view = byThread.get(e.about);
      if (e.state === "blocked") {
        if (!view || e.turn !== view.turns || e.casmId !== view.casmId) continue;
        const display = threadDisplay(view);
        if (display.state !== "no_question" && display.state !== "read_setup") continue;
      }
      items.push({
        seq: e.seq,
        at: e.at,
        kind: "thread",
        thread: e.about,
        title: view?.title ?? e.about,
        state: e.state,
        reason: view?.reason ?? null,
        lastPost: view?.lastPost ?? null,
        branch: view?.branch ?? null,
      });
    } else if (e.kind === "coordinator.paused" || e.kind === "coordinator.failed") {
      items.push({
        seq: e.seq,
        at: e.at,
        kind: "coordinator",
        state: e.kind === "coordinator.paused" ? "paused" : "failed",
        reason: text(e.reason),
      });
    }
  }
  return items;
}

export type FollowOptions = {
  after?: number;
  once: boolean;
  timeoutSec?: number;
  pollMs: number;
  write?: (line: string) => void;
  warn?: (line: string) => void;
};

function stamp(dir: string, project: string): string {
  const stat = statSync(join(projectPath(dir, project), "events.jsonl"));
  return `${stat.size}:${stat.mtimeMs}`;
}

// Exit 0 after --once printed its batch, 10 when --timeout passed first.
export async function follow(
  dir: string,
  project: string,
  options: FollowOptions,
): Promise<number> {
  readConfig(dir, project);
  const write = options.write ?? ((line) => process.stdout.write(line));
  const warn = options.warn ?? ((line) => process.stderr.write(line));
  const deadline =
    options.timeoutSec === undefined ? Infinity : Date.now() + options.timeoutSec * 1000;
  let cursor = options.after ?? readEvents(dir, project).at(-1)?.seq ?? 0;
  let hub = isHubRunning(dir);
  warn(
    `casm follow: ${project} の seq ${cursor} より後の返信・カード・報告を${
      options.timeoutSec === undefined ? "" : `最大 ${options.timeoutSec} 秒`
    }待つ（届くたびに標準出力へ JSON を 1 行${options.once ? "、最初の 1 回で終わる" : "。Ctrl-C で止まる"}）\n`,
  );
  if (!hub)
    warn(
      `casm follow: hub が動いていない。返信や報告は casm hub run --project ${project} が動くまで届かない\n`,
    );
  let last = "";
  for (let beat = 0; ; beat += 1) {
    const now = stamp(dir, project);
    if (now !== last) {
      last = now;
      const events = readEvents(dir, project);
      const items = pickForCaller(project, events, deriveAll(events, recordLookup(dir)), cursor);
      for (const item of items) write(`${JSON.stringify(item)}\n`);
      if (items.length > 0) {
        cursor = items.at(-1)!.seq;
        if (options.once) return 0;
      }
    }
    if (beat % 10 === 9) {
      const running = isHubRunning(dir);
      if (hub && !running) warn(`casm follow: hub が止まった（${project}）\n`);
      if (!hub && running) warn(`casm follow: hub が動き出した（${project}）\n`);
      hub = running;
    }
    if (Date.now() >= deadline) {
      write(`${JSON.stringify({ kind: "timeout", seq: cursor })}\n`);
      return 10;
    }
    await sleep(options.pollMs);
  }
}
