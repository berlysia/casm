import { pendingDiscard } from "./discard-state.ts";
import { workerMarkers } from "../env.ts";
import { attachmentIds, snapshotAttachments } from "./files.ts";
import { queueIndex } from "./queue-state.ts";
import { approvedDelivery, pendingInputReason } from "./delivery-state.ts";
// casm project: entry points that record the person's own word (answer, close, human send/say).
// The check is a fence, not a boundary: a process with the user's uid can allocate a terminal and
// clear these variables. Stage 5 adds presence-bound approval; until then assurance is "tty".
import { approveDelivery, prepareDelivery } from "./delivery.ts";
import { describePlan } from "./types.ts";

import { AGENT_HINTS, localAgentName } from "../envelope.ts";
import { failure } from "../state.ts";
import { cardsOf, deriveThread, takesText, visible } from "./derive.ts";
import type { Card } from "./derive.ts";
import { textProblem } from "./protocol.ts";
import { relayEvent } from "./relay.ts";
import { appendEvents, checkCard, checkThread, COORD, requireActiveProject } from "./store.ts";
import type { Event, NewEvent, Origin } from "./store.ts";
import { branchRef, failedTurnProblem, recordLookup, threadView } from "./thread.ts";

export type Tty = { stdin: boolean; stderr: boolean };
const AGENT_MARKERS = [...workerMarkers, ...AGENT_HINTS];
export function agentMarked(env: NodeJS.ProcessEnv): boolean {
  return AGENT_MARKERS.some((key) => env[key] !== undefined && env[key] !== "");
}
// bodyOnStdin: the text arrives through stdin, so only stderr can show a terminal.
export function isHuman(env: NodeJS.ProcessEnv, tty: Tty, bodyOnStdin = false): boolean {
  if (agentMarked(env)) return false;
  return tty.stderr && (bodyOnStdin || tty.stdin);
}
// The person's own interactive session (Claude Code, Codex, ...) speaks for them: any agent
// session that is not a casm worker. The person chose this over gating on agent-board's taint.
export function vouchedBySession(env: NodeJS.ProcessEnv): boolean {
  return (
    agentMarked(env) && !workerMarkers.some((key) => env[key] !== undefined && env[key] !== "")
  );
}
// Who sent a message that did not pass the person check: an agent session when its marks show,
// otherwise a process without a terminal (a pipe, a script).
function agentFrom(env: NodeJS.ProcessEnv): string {
  return agentMarked(env) ? localAgentName(env) : "no-terminal";
}
function requireHuman(env: NodeJS.ProcessEnv, tty: Tty, what: string, bodyOnStdin = false): void {
  if (!isHuman(env, tty, bodyOnStdin))
    throw failure(
      13,
      `${what} needs the person at a terminal (agent sessions cannot do this) — 自分の端末で casm を直接実行するか、Web UI（casm web、passkey で本人確認）から操作する`,
    );
}
export function checkMessage(text: string): string {
  if (text.length < 1 || text.length > 8000)
    throw failure(
      2,
      `Message must be 1-8000 characters (got ${text.length}) — 長い資料は casm files add でファイル一覧に保存し、本文ではその名前を示す`,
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

export type AnswerResult = {
  card: string;
  option: number | null;
  label: string | null;
  text?: string;
};
// `text`: the person's own words, alone (choice null) or beside an option.
export function answer(
  dir: string,
  project: string,
  cardId: string,
  choice: string | null,
  env: NodeJS.ProcessEnv,
  tty: Tty,
  text: string | null = null,
  bodyOnStdin = false,
): AnswerResult {
  requireActiveProject(dir, project);
  parseAnswer(cardId, choice, text);
  requireHuman(env, tty, "answer", bodyOnStdin);
  return recordAnswer(dir, project, cardId, choice, { assurance: "tty" }, undefined, text);
}
export function parseAnswer(
  cardId: string,
  choice: string | null,
  text: string | null = null,
): { seq: number; option: number | null; text: string | null } {
  const seq = checkCard(cardId);
  if (choice === null && text === null)
    throw failure(
      2,
      "Answer with an option number or your own words — 選択肢の番号か、-- の後ろに文を書いて答える",
    );
  if (choice !== null && !/^[1-9]$/.test(choice))
    throw failure(
      2,
      `Option must be a number from 1 (got ${JSON.stringify(choice)}) — 選択肢の番号（1〜9）で答える。選択肢は受信箱（casm inbox <project>）で確かめる`,
    );
  return {
    seq,
    option: choice === null ? null : Number(choice),
    text: text === null ? null : checkAnswerText(text),
  };
}
// The person's own words on a card are a message of theirs: the same length and characters.
export function checkAnswerText(text: string): string {
  if (text.trim() === "")
    throw failure(2, "The answer text is blank — 答えの文を書くか、番号だけで答える");
  return checkMessage(text);
}
export function recordAnswer(
  dir: string,
  project: string,
  cardId: string,
  choice: string | null,
  proof: Proof,
  check?: CardCheck,
  words: string | null = null,
): AnswerResult {
  const { seq, option, text } = parseAnswer(cardId, choice, words);
  let label: string | null = null;
  appendEvents(dir, project, (events) => {
    const card = findCard(events, cardId, seq);
    if (option !== null && option > card.options.length)
      throw failure(
        2,
        `Option out of range: ${option} — ${cardId} の選択肢は 1〜${card.options.length}`,
      );
    if (text !== null && !takesText(card))
      throw failure(2, `${cardId} takes an option number only — hub の確認カードは番号で答える`);
    check?.(card);
    label = option === null ? null : card.options[option - 1]!.label;
    const { state } = deriveThread(events, card.thread, recordLookup(dir));
    return answerEvents(card, option, proof, state === "done" || state === "failed", text);
  });
  return { card: cardId, option, label, ...(text !== null && { text }) };
}
// The answer, and for a thread's card the coordinator's own notice of it. `relay` on the answer
// records which notice is due, so the hub can restore one that was cut off (missingRelays).
// `ended`: the thread cannot take the answer.
export function answerEvents(
  card: Card,
  option: number | null,
  proof: Proof,
  ended: boolean,
  text: string | null = null,
): NewEvent[] {
  return [
    {
      ...proof,
      kind: "card.answered",
      origin: "human",
      thread: card.thread,
      card: card.card,
      ...(option !== null && { option, label: card.options[option - 1]!.label }),
      ...(text !== null && { text }),
      cardSha256: card.cardSha256,
      ...(card.thread !== COORD && { relay: ended ? "direct" : "along" }),
    },
    ...(card.thread === COORD ? [] : [relayEvent(card, ended)]),
  ];
}
// An open card, or a refusal (exit 2). A card outlives its thread: the coordinator takes the
// answer. The hub's own gates do not, since nothing is left to start.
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
      `Card withdrawn: ${cardId} — ${card.thread === COORD ? "調整役" : "スレッド"}が答えを待たずに取り下げたので答えなくてよい`,
    );
  if (card.origin === "hub" && closedOrFailed(events, card.thread))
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
export type MessageOptions = {
  workResult?: number;
  replyTo?: number;
  interrupt?: boolean;
  attachments?: string[];
};

function writeMessage(
  dir: string,
  project: string,
  thread: string,
  text: string,
  author: { origin: Origin; from: string; vouched?: boolean } & Partial<Proof>,
  options: MessageOptions,
): Event {
  checkThread(thread);
  const ids = attachmentIds(options.attachments ?? []);
  if (text || !ids.length) checkMessage(text);
  return appendEvents(dir, project, (events) => {
    const { replyTo, interrupt } = options;
    if (
      replyTo !== undefined &&
      (!Number.isSafeInteger(replyTo) || !events.some((e) => e.seq === replyTo))
    )
      throw failure(2, "replyTo must name an existing event in this project");
    const lookup = recordLookup(dir);
    const view = deriveThread(events, thread, lookup);
    if (thread !== COORD && view.createdSeq === null)
      throw failure(2, "Thread not found: " + thread);
    if (thread !== COORD && view.state === "done")
      throw failure(2, "Thread is " + view.state + "; start a new thread — 続きは調整役に頼む");
    if (thread !== COORD && view.state === "failed") {
      const problem = failedTurnProblem(events, view, view.casmId ? lookup(view.casmId) : null);
      if (problem) throw failure(2, "Thread is failed: " + problem);
      if (author.origin !== "human" && !author.vouched && author.from !== COORD)
        throw failure(2, "再開には人または調整役からの追送が必要です");
    }
    const { workResult } = options;
    if (workResult !== undefined) {
      if (author.origin !== "human" || !text.trim()) throw failure(2, "作業結果を入力してください");
      if (view.humanWork?.seq !== workResult)
        throw failure(4, "作業依頼が更新されたか、すでに結果が届いています。一覧を確認してください");
    }
    const message: NewEvent = {
      ...(workResult === undefined ? {} : { workResult }),
      kind: "message",
      ...author,
      thread,
      text,
      ...(replyTo === undefined ? {} : { replyTo }),
      ...(interrupt ? { interrupt: true } : {}),
    };
    if (interrupt && (thread !== COORD || (author.origin !== "human" && !author.vouched)))
      throw failure(13, "Interrupt needs the person or their interactive session");
    if (
      interrupt &&
      author.assurance === "tailnet" &&
      Date.now() < (queueIndex(visible(events)).nextInterrupt.get(thread) ?? 0)
    )
      throw failure(4, "Wait three seconds between interrupts");
    if (ids.length) message.attachments = snapshotAttachments(dir, project, ids, "message");
    const approval = approvedDelivery(events, thread);
    if (approval) {
      if (author.origin !== "human" && !author.vouched)
        throw failure(4, "納品中です。別スレッドを起票してください");
      return [
        message,
        {
          kind: "delivery.progress",
          origin: "hub",
          thread,
          stage: "review",
          reason: pendingInputReason,
          approval: approval.seq,
        },
      ];
    }
    if (!interrupt) return [message];
    const record = view.casmId ? lookup(view.casmId) : null;
    return record?.status === "running"
      ? [
          message,
          {
            kind: "coord.interrupt",
            origin: author.origin,
            thread,
            casmId: record.casmId,
            turn: record.turns.length + 1,
          },
        ]
      : [message];
  })[0]!;
}

export function recordMessage(
  dir: string,
  project: string,
  thread: string,
  text: string,
  proof: Proof,
  options: MessageOptions = {},
): Event {
  return writeMessage(
    dir,
    project,
    thread,
    text,
    { ...proof, origin: "human", from: "human" },
    options,
  );
}

function messageAuthor(env: NodeJS.ProcessEnv, tty: Tty, bodyOnStdin: boolean) {
  const origin = originOf(env, tty, bodyOnStdin);
  return {
    origin,
    from: origin === "human" ? "human" : agentFrom(env),
    ...(origin === "agent" && vouchedBySession(env) ? { vouched: true } : {}),
  };
}

export function send(
  dir: string,
  project: string,
  thread: string,
  text: string,
  env: NodeJS.ProcessEnv,
  tty: Tty,
  bodyOnStdin: boolean,
  replyTo?: number,
): Event {
  if (thread === COORD) throw failure(2, "Use casm say to talk to the coordinator");
  return writeMessage(
    dir,
    project,
    thread,
    text,
    messageAuthor(env, tty, bodyOnStdin),
    replyTo === undefined ? {} : { replyTo },
  );
}

export function say(
  dir: string,
  project: string,
  text: string,
  env: NodeJS.ProcessEnv,
  tty: Tty,
  bodyOnStdin: boolean,
  options: MessageOptions = {},
): Event {
  return writeMessage(dir, project, COORD, text, messageAuthor(env, tty, bodyOnStdin), options);
}

export function recordTarget(
  dir: string,
  project: string,
  thread: string,
  ref: unknown,
  proof: Proof,
): Event {
  checkThread(thread, false);
  return appendEvents(dir, project, (events) => {
    const lookup = recordLookup(dir);
    const view = deriveThread(events, thread, lookup);
    if (!view.createdSeq || view.state === "done") throw failure(2, "Expected an open thread");
    const record = view.casmId ? lookup(view.casmId) : null;
    const created = events.findLast(
      (e) => e.seq === view.createdSeq || (e.kind === "thread.base" && e.thread === thread),
    )!;
    const repo =
      record?.worktree?.repo ??
      (typeof created.cwd === "string" ? created.cwd : requireActiveProject(dir, project).repo);
    if (pendingDiscard(events, thread)) throw failure(4, "閉じる案を確認中です");
    if (approvedDelivery(events, thread)) throw failure(4, "納品中です");
    const isDefault =
      typeof created.defaultBranch === "string" &&
      (ref === created.targetRef || ref === created.defaultBranch);
    const targetRef = isDefault ? String(created.targetRef) : branchRef(repo, ref);
    if (targetRef === "refs/heads/" + view.branch)
      throw failure(2, "Target must differ from the worker branch");
    return [{ ...proof, kind: "thread.target", origin: "human", thread, targetRef }];
  })[0]!;
}
export const VERDICTS = ["adopted", "patched", "redone", "discarded"] as const;
export function close(
  dir: string,
  project: string,
  thread: string,
  verdict: string | undefined,
  env: NodeJS.ProcessEnv,
  tty: Tty,
  options: { merge?: boolean; planId?: string | undefined } = {},
): Event {
  requireActiveProject(dir, project);
  checkClose(thread, verdict, options.merge === true);
  requireHuman(env, tty, "thread close");
  if (
    options.merge ||
    ((verdict === undefined || verdict === "adopted") && threadView(dir, project, thread).branch)
  ) {
    if (!options.planId) {
      const plan = prepareDelivery(dir, project, thread, env);
      throw failure(
        2,
        describePlan(plan) + "\n承認するには --plan " + plan.id + " を付けてください",
      );
    }
    return approveDelivery(dir, project, thread, options.planId, { assurance: "tty" }, env);
  }
  return recordClose(dir, project, thread, verdict, { assurance: "tty" });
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
  proof: Proof | (() => Proof),
  check?: () => void,
): Event {
  requireActiveProject(dir, project);
  checkClose(thread, verdict);
  return appendEvents(dir, project, (events) => {
    if (!events.some((e) => e.thread === thread && e.kind === "thread.created"))
      throw failure(2, "Thread not found: " + thread);
    if (events.some((e) => e.thread === thread && e.kind === "thread.closed"))
      throw failure(
        2,
        `Thread already closed: ${thread} — 様子は casm thread read <project> ${thread}`,
      );
    if (pendingDiscard(events, thread)) throw failure(4, "閉じる案を確認中です");
    if (approvedDelivery(events, thread)) throw failure(4, "納品中です");
    if (
      (verdict === undefined || verdict === "adopted") &&
      deriveThread(events, thread, recordLookup(dir)).branch
    )
      throw failure(4, "納品案の承認が必要です");
    check?.();
    return [
      {
        ...(typeof proof === "function" ? proof() : proof),
        kind: "thread.closed",
        origin: "human",
        thread,
        ...(verdict === undefined ? {} : { verdict }),
      },
    ];
  })[0]!;
}
export { requireHuman };
