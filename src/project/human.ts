// casm project: entry points that record the person's own word (answer, close, human send/say).
// The check is a fence, not a boundary: a process with the user's uid can allocate a terminal and
// clear these variables. Stage 5 adds presence-bound approval; until then assurance is "tty".
import { resolveBoard } from "../board.ts";
import { AGENT_HINTS, localAgentName } from "../envelope.ts";
import { failure } from "../state.ts";
import { cardsOf, visible } from "./derive.ts";
import { textProblem } from "./protocol.ts";
import { appendEvents, checkCard, checkThread, COORD, readEvents } from "./store.ts";
import type { Event, Origin } from "./store.ts";
import { threadView } from "./thread.ts";

export type Tty = { stdin: boolean; stderr: boolean };
const AGENT_MARKERS = ["CASM_DEPTH", "CASM_SELF", "CASM_PARENT", ...AGENT_HINTS];
export function agentMarked(env: NodeJS.ProcessEnv): boolean {
  return AGENT_MARKERS.some((key) => env[key] !== undefined && env[key] !== "");
}
// bodyOnStdin: the text arrives through stdin, so only stderr can show a terminal.
export function isHuman(env: NodeJS.ProcessEnv, tty: Tty, bodyOnStdin = false): boolean {
  if (agentMarked(env)) return false;
  return tty.stderr && (bodyOnStdin || tty.stdin);
}
const WORKER_MARKERS = ["CASM_DEPTH", "CASM_SELF", "CASM_PARENT"];
// The person's own interactive session (Claude Code, Codex, ...) speaks for them when it is not a
// casm worker and agent-board shows it has not read outside content. Without agent-board, no.
export function vouchedBySession(env: NodeJS.ProcessEnv, cwd = process.cwd()): boolean {
  if (!agentMarked(env) || WORKER_MARKERS.some((key) => env[key] !== undefined && env[key] !== ""))
    return false;
  try {
    return !resolveBoard(env, cwd).callerTainted;
  } catch {
    return false;
  }
}
// Who sent a message that did not pass the person check: an agent session when its marks show,
// otherwise a process without a terminal (a pipe, a script).
function agentFrom(env: NodeJS.ProcessEnv): string {
  return agentMarked(env) ? localAgentName(env) : "no-terminal";
}
function requireHuman(env: NodeJS.ProcessEnv, tty: Tty, what: string): void {
  if (!isHuman(env, tty))
    throw failure(13, `${what} needs the person at a terminal (agent sessions cannot do this)`);
}
export function checkMessage(text: string): string {
  if (text.length < 1 || text.length > 8000) throw failure(2, "Message must be 1-8000 characters");
  const problem = textProblem(text, true);
  if (problem !== null) throw failure(2, `Message has a ${problem}`);
  return text;
}

export function answer(
  dir: string,
  project: string,
  cardId: string,
  choice: string,
  env: NodeJS.ProcessEnv,
  tty: Tty,
): { card: string; option: number; label: string } {
  const seq = checkCard(cardId);
  if (!/^[1-9]$/.test(choice)) throw failure(2, "Option must be a number from 1");
  const option = Number(choice);
  requireHuman(env, tty, "answer");
  let label = "";
  appendEvents(dir, project, (events) => {
    const cards = cardsOf(visible(events));
    const card = cards.get(cardId);
    if (card === undefined || card.seq !== seq) throw failure(2, `Card not found: ${cardId}`);
    if (card.answered !== null) throw failure(2, `Card already answered: ${cardId}`);
    if (option > card.options.length) throw failure(2, `Option out of range: ${option}`);
    if (closedOrFailed(events, card.thread))
      throw failure(2, `The card's thread is closed: ${cardId}`);
    label = card.options[option - 1]!.label;
    return [
      {
        kind: "card.answered",
        origin: "human",
        thread: card.thread,
        card: cardId,
        option,
        label,
        cardSha256: card.cardSha256,
        assurance: "tty",
      },
    ];
  });
  return { card: cardId, option, label };
}
function closedOrFailed(events: Event[], thread: string): boolean {
  return events.some(
    (e) => e.thread === thread && (e.kind === "thread.closed" || e.kind === "thread.failed"),
  );
}

export function originOf(env: NodeJS.ProcessEnv, tty: Tty, bodyOnStdin: boolean): Origin {
  return isHuman(env, tty, bodyOnStdin) ? "human" : "agent";
}
export function send(
  dir: string,
  project: string,
  thread: string,
  text: string,
  env: NodeJS.ProcessEnv,
  tty: Tty,
  bodyOnStdin: boolean,
): Event {
  checkThread(thread);
  if (thread === COORD) throw failure(2, "Use casm say to talk to the coordinator");
  checkMessage(text);
  const view = threadView(dir, project, thread);
  if (view.state === "done" || view.state === "failed")
    throw failure(2, `Thread is ${view.state}; start a new thread`);
  const origin = originOf(env, tty, bodyOnStdin);
  const vouched = origin === "agent" && vouchedBySession(env);
  return appendEvents(dir, project, (events) => {
    if (closedOrFailed(events, thread)) throw failure(2, `Thread is closed: ${thread}`);
    return [
      {
        kind: "message",
        origin,
        thread,
        text,
        from: origin === "human" ? "human" : agentFrom(env),
        ...(vouched ? { vouched: true } : {}),
      },
    ];
  })[0]!;
}
export function say(
  dir: string,
  project: string,
  text: string,
  env: NodeJS.ProcessEnv,
  tty: Tty,
  bodyOnStdin: boolean,
): Event {
  checkMessage(text);
  readEvents(dir, project);
  const origin = originOf(env, tty, bodyOnStdin);
  const vouched = origin === "agent" && vouchedBySession(env);
  return appendEvents(dir, project, () => [
    {
      kind: "message",
      origin,
      thread: COORD,
      text,
      from: origin === "human" ? "human" : agentFrom(env),
      ...(vouched ? { vouched: true } : {}),
    },
  ])[0]!;
}
export const VERDICTS = ["adopted", "patched", "redone", "discarded"] as const;
export function close(
  dir: string,
  project: string,
  thread: string,
  verdict: string | undefined,
  env: NodeJS.ProcessEnv,
  tty: Tty,
): Event {
  checkThread(thread);
  if (thread === COORD) throw failure(2, "The coordinator is not closed; use coordinator renew");
  if (verdict !== undefined && !(VERDICTS as readonly string[]).includes(verdict))
    throw failure(2, `--verdict must be one of: ${VERDICTS.join(", ")}`);
  requireHuman(env, tty, "thread close");
  threadView(dir, project, thread);
  return appendEvents(dir, project, (events) => {
    if (events.some((e) => e.thread === thread && e.kind === "thread.closed"))
      throw failure(2, `Thread already closed: ${thread}`);
    return [
      {
        kind: "thread.closed",
        origin: "human",
        thread,
        ...(verdict === undefined ? {} : { verdict }),
        assurance: "tty",
      },
    ];
  })[0]!;
}
export { requireHuman };
