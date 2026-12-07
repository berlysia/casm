// casm project: entry points that record the person's own word (answer, close, human send/say).
// The check is a fence, not a boundary: a process with the user's uid can allocate a terminal and
// clear these variables. Stage 5 adds presence-bound approval; until then assurance is "tty".
import { adopt } from "./adopt.ts";
import type { Adoption } from "./adopt.ts";
import { AGENT_HINTS, localAgentName } from "../envelope.ts";
import { failure } from "../state.ts";
import { cardsOf, visible } from "./derive.ts";
import type { Card } from "./derive.ts";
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
// The person's own interactive session (Claude Code, Codex, ...) speaks for them: any agent
// session that is not a casm worker. The person chose this over gating on agent-board's taint.
export function vouchedBySession(env: NodeJS.ProcessEnv): boolean {
  return (
    agentMarked(env) && !WORKER_MARKERS.some((key) => env[key] !== undefined && env[key] !== "")
  );
}
// Who sent a message that did not pass the person check: an agent session when its marks show,
// otherwise a process without a terminal (a pipe, a script).
function agentFrom(env: NodeJS.ProcessEnv): string {
  return agentMarked(env) ? localAgentName(env) : "no-terminal";
}
function requireHuman(env: NodeJS.ProcessEnv, tty: Tty, what: string): void {
  if (!isHuman(env, tty))
    throw failure(
      13,
      `${what} needs the person at a terminal (agent sessions cannot do this) — 自分の端末で casm を直接実行するか、Web の窓（casm web、passkey で本人確認）から操作する`,
    );
}
export function checkMessage(text: string): string {
  if (text.length < 1 || text.length > 8000)
    throw failure(
      2,
      `Message must be 1-8000 characters (got ${text.length}) — 長い資料は casm files add で棚に置き、本文ではその名前を示す`,
    );
  const problem = textProblem(text, true);
  if (problem !== null) throw failure(2, `Message has a ${problem}`);
  return text;
}

// How the person was confirmed, and what to keep with the record (stage 5 keeps the passkey
// assertion so a later verifier can check it again).
export type Proof = { assurance: "tty" | "passkey" | "tailnet"; [key: string]: unknown };
// Runs inside the ledger lock, after the card checks and before the append; throws to refuse.
export type CardCheck = (card: Card) => void;

export function answer(
  dir: string,
  project: string,
  cardId: string,
  choice: string,
  env: NodeJS.ProcessEnv,
  tty: Tty,
): { card: string; option: number; label: string } {
  parseAnswer(cardId, choice);
  requireHuman(env, tty, "answer");
  return recordAnswer(dir, project, cardId, choice, { assurance: "tty" });
}
function parseAnswer(cardId: string, choice: string): { seq: number; option: number } {
  const seq = checkCard(cardId);
  if (!/^[1-9]$/.test(choice))
    throw failure(
      2,
      `Option must be a number from 1 (got ${JSON.stringify(choice)}) — 選択肢の番号（1〜9）で答える。選択肢は受信箱（casm inbox <project>）で確かめる`,
    );
  return { seq, option: Number(choice) };
}
export function recordAnswer(
  dir: string,
  project: string,
  cardId: string,
  choice: string,
  proof: Proof,
  check?: CardCheck,
): { card: string; option: number; label: string } {
  const { seq, option } = parseAnswer(cardId, choice);
  let label = "";
  appendEvents(dir, project, (events) => {
    const card = findCard(events, cardId, seq);
    if (option > card.options.length)
      throw failure(
        2,
        `Option out of range: ${option} — ${cardId} の選択肢は 1〜${card.options.length}`,
      );
    check?.(card);
    label = card.options[option - 1]!.label;
    return [
      {
        ...proof,
        kind: "card.answered",
        origin: "human",
        thread: card.thread,
        card: cardId,
        option,
        label,
        cardSha256: card.cardSha256,
      },
    ];
  });
  return { card: cardId, option, label };
}
// An open card on a thread that is still open, or a refusal (exit 2).
export function findCard(events: Event[], cardId: string, seq = checkCard(cardId)): Card {
  const card = cardsOf(visible(events)).get(cardId);
  if (card === undefined || card.seq !== seq)
    throw failure(
      2,
      `Card not found: ${cardId} — 開いているカードは受信箱（casm inbox <project>）で確かめる`,
    );
  if (card.answered !== null)
    throw failure(
      2,
      `Card already answered: ${cardId} — 答えは取り消せない。続きは受信箱で確かめる`,
    );
  if (card.withdrawn !== null)
    throw failure(
      2,
      `Card withdrawn: ${cardId} — スレッドが答えを待たずに先へ進んだので答えなくてよい`,
    );
  if (closedOrFailed(events, card.thread))
    throw failure(
      2,
      `The card's thread is closed: ${cardId} — スレッド ${card.thread} は閉じているか失敗したので答えられない`,
    );
  return card;
}
function closedOrFailed(events: Event[], thread: string): boolean {
  return events.some(
    (e) => e.thread === thread && (e.kind === "thread.closed" || e.kind === "thread.failed"),
  );
}

export function originOf(env: NodeJS.ProcessEnv, tty: Tty, bodyOnStdin: boolean): Origin {
  return isHuman(env, tty, bodyOnStdin) ? "human" : "agent";
}
// The person's message from the web (stage 5): origin human, confirmed by the tailnet identity.
export function recordMessage(
  dir: string,
  project: string,
  thread: string,
  text: string,
  proof: Proof,
): Event {
  checkThread(thread);
  checkMessage(text);
  if (thread !== COORD) {
    const view = threadView(dir, project, thread);
    if (view.state === "done" || view.state === "failed")
      throw failure(2, `Thread is ${view.state}; start a new thread — 続きは調整役に頼む`);
  } else readEvents(dir, project);
  return appendEvents(dir, project, (events) => {
    if (thread !== COORD && closedOrFailed(events, thread))
      throw failure(2, `Thread is closed: ${thread} — 続きは調整役に頼む`);
    return [{ ...proof, kind: "message", origin: "human", thread, text, from: "human" }];
  })[0]!;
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
  if (thread === COORD)
    throw failure(2, `Use casm say to talk to the coordinator — 例: casm say ${project} -- "..."`);
  checkMessage(text);
  const view = threadView(dir, project, thread);
  if (view.state === "done" || view.state === "failed")
    throw failure(
      2,
      `Thread is ${view.state}; start a new thread — 続きは調整役に頼む（casm say ${project} -- "..."）`,
    );
  const origin = originOf(env, tty, bodyOnStdin);
  const vouched = origin === "agent" && vouchedBySession(env);
  return appendEvents(dir, project, (events) => {
    if (closedOrFailed(events, thread))
      throw failure(2, `Thread is closed: ${thread} — 続きは調整役に頼む`);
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
  options: { merge?: boolean } = {},
): Event {
  checkClose(thread, verdict, options.merge === true);
  requireHuman(env, tty, "thread close");
  const merged = options.merge === true ? adoptOpen(dir, project, thread) : undefined;
  return recordClose(dir, project, thread, verdict, {
    assurance: "tty",
    ...(merged === undefined ? {} : { merged }),
  });
}
// Merges an open thread's branch (closing it is the caller's next step).
export function adoptOpen(dir: string, project: string, thread: string): Adoption {
  const view = threadView(dir, project, thread);
  if (view.state === "done")
    throw failure(
      2,
      `Thread already closed: ${thread} — 様子は casm thread read <project> ${thread}`,
    );
  return adopt(dir, view);
}
export function checkClose(thread: string, verdict: string | undefined, merge = false): void {
  checkThread(thread);
  if (merge && verdict !== "adopted")
    throw failure(2, "--merge goes with --verdict adopted — 取り込むのは採用したときだけ");
  if (thread === COORD)
    throw failure(
      2,
      "The coordinator is not closed; use coordinator renew — 調整役をやり直すなら casm coordinator renew <project>",
    );
  if (verdict !== undefined && !(VERDICTS as readonly string[]).includes(verdict))
    throw failure(
      2,
      `--verdict must be one of: ${VERDICTS.join(", ")} (got ${verdict}) — 例: --verdict adopted`,
    );
}
export function recordClose(
  dir: string,
  project: string,
  thread: string,
  verdict: string | undefined,
  proof: Proof,
  check?: () => void,
): Event {
  checkClose(thread, verdict);
  threadView(dir, project, thread);
  return appendEvents(dir, project, (events) => {
    if (events.some((e) => e.thread === thread && e.kind === "thread.closed"))
      throw failure(
        2,
        `Thread already closed: ${thread} — 様子は casm thread read <project> ${thread}`,
      );
    check?.();
    return [
      {
        ...proof,
        kind: "thread.closed",
        origin: "human",
        thread,
        ...(verdict === undefined ? {} : { verdict }),
      },
    ];
  })[0]!;
}
export { requireHuman };
