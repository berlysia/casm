import { verifyReason } from "./verify.ts";
import { deliveryText } from "./delivery.ts";
import { externalSender, isNotice } from "../../../message-source.ts";
import {
  holdSource,
  coordinatorRejection,
  DELIVERY_STAGES,
  rejectionNotice,
  requestLabels,
  requestNext,
} from "../../../thread-state.ts";
import type {
  Attachment,
  Card,
  Event,
  QueueMessage,
  QueueMessageState,
  ThreadView,
} from "../../../types.ts";
import type {
  InboxResponse,
  ThreadResponse,
  PendingRequestItem,
  DiagnosticsResponse,
  DiagnosticBlock,
} from "../../types.ts";
import { awaitsDeliveryApproval, isCardAnswerable, isCardOpen } from "./cards.ts";
import { displayLabel, stateLabel, verdictLabel } from "./status.ts";
import { clip } from "./text.ts";
import { coordinatorLabel } from "./models.ts";

const INTERNAL_EVENTS = new Set([
  "capture.retired",
  "delivered",
  "message.promoted",
  "message.withdrawn",
  "queue.claimed",
  "queue.released",
  "turn.finished",
  "progress",
  "report",
  "state",
  "card.answered",
  "card.relayed",
  // The asker's own conversation says so; elsewhere it stays in the log.
  "card.withdrawn",
  // A reminder never reaches the person; the hub answers its writer.
  "card.reminded",
  "compact.started",
  "coordination.check",
  "stall.signal",
  "ledger.lookup",
  "memory.lookup",
  "thread.linked",
  "thread.routed",
  // The thread header already shows the current worktree check.
  "thread.unchanged",
  "recorder.done",
  "recorder.failed",
  "protocol.rejected",
]);
// The hub's own notes (derive.ts UNLISTED). The event they lead to has its line, so they never
// show, not even in the detail log.
const HUB_NOTES = new Set([
  "memory.deferred",
  "thread.handed",
  "capture.retention",
  "read-path.changed",
]);
// Internal events that can still give a conversation a line: a state worth telling, an answer,
// words that were no reply, a refused instruction.
const SOMETIMES_SHOWN = new Set([
  "report",
  "card.answered",
  "card.withdrawn",
  "turn.finished",
  "protocol.rejected",
]);
// Where a conversation shows an event of this kind, for a link that is about to go there.
export function shownIn(kind: string): "conversation" | "detail" | "nowhere" {
  if (HUB_NOTES.has(kind)) return "nowhere";
  return INTERNAL_EVENTS.has(kind) && !SOMETIMES_SHOWN.has(kind) ? "detail" : "conversation";
}
const listed = (events: Event[]) =>
  Array.isArray(events) ? events.filter((event) => !HUB_NOTES.has(event.kind)) : [];
const REPORT_DIVIDER_STATES = new Set(["review_ready", "failed", "paused", "done"]);
export const UNDELIVERED_LABEL = "未配達";
export const THREAD_CREATED_PREFIX = "スレッド作成　";

type CardOwner = Pick<ThreadView, "thread" | "role" | "title" | "state">;
export type DeliveryOwner = CardOwner & Pick<ThreadView, "branch" | "targetRef" | "delivery">;
export type DividerAction =
  // A linked line is one line whose title gives way. One that ends in a free-length reason wraps
  // instead, so the reason never runs under the time or squeezes the title away.
  | { kind: "thread"; thread: string; label: string; wrap?: true }
  | { kind: "thread-request"; title: string; agent: string | null; wait?: string }
  | { kind: "diff" }
  | { kind: "file"; path: string };
export type ThreadMention = { thread: string; title: string };
type Item =
  | {
      kind: "message";
      side: "left" | "right";
      who: string;
      replyable: boolean;
      replyTo?: number;
      text: string;
      tainted: boolean;
      undelivered: boolean;
      attachments?: Attachment[];
      queue?: QueueMessageState;
      tone: "relay" | "proxy" | null;
      mentions?: ThreadMention[];
    }
  | { kind: "divider"; text: string; tone: string | null; action: DividerAction | null }
  | { kind: "card"; card: Card; owner: CardOwner }
  | { kind: "delivery"; owner: DeliveryOwner }
  | {
      kind: "answer";
      question: string;
      text: string;
      owner?: CardOwner & Pick<ThreadView, "undelivered">;
    }
  | { kind: "log"; eventKind: string; text: string; attachments?: Attachment[] }
  | { kind: "brief"; text: string }
  // A note a session leaves for the next one. It is written for the agent, so the conversation
  // folds it to one line and opens the whole text on request.
  | { kind: "handoff"; summary: string; text: string }
  // What a finished turn said outside its reply. It never reached the person as a reply, so it
  // folds to a line that says so; while the turn runs, nothing of it shows.
  | { kind: "aside"; summary: string; text: string };

export type ConversationItem = Item & { seq: number; at: string | null };
export type Conversation = {
  items: ConversationItem[];
  working: boolean;
  progress: ThreadView["progress"];
  undeliveredCount: number;
};

export function eventSummary(event: Event): string {
  const parts = [`#${event.seq}`];
  if (event.origin) parts.push(event.origin);
  if (event.kind === "delivered" && Array.isArray(event.seqs)) {
    parts.push(`配達　${event.seqs.map((s) => `#${s}`).join(", ")}`);
  } else if (event.kind === "message.withdrawn" || event.kind === "message.promoted") {
    parts.push(
      `投稿 #${event.about} を${event.kind === "message.withdrawn" ? "取り下げ" : "割り込みに変更"}`,
    );
  } else if (event.kind === "turn.finished") {
    if (event.turn !== undefined) parts.push(`turn ${event.turn}`);
    if (event.status) parts.push(`status: ${event.status}`);
    if (event.reason) parts.push(`理由　${event.reason}`);
  } else if (event.kind === "protocol.rejected") {
    parts.push(rejectionNotice(String(event.reason)).text);
  } else if (event.kind === "report") {
    if (event.about) parts.push(String(event.about));
    if (event.state) parts.push(stateLabel(String(event.state)));
    if (event.card) parts.push(String(event.card));
  } else if (event.kind === "state") {
    parts.push(
      `${stateLabel(String(event.state ?? ""))}${event.reason ? ` — ${event.reason}` : ""}`,
    );
  } else if (event.kind === "progress" && Array.isArray(event.items)) {
    parts.push(
      event.items
        .map((i) => `${i.status === "done" ? "✓" : i.status === "doing" ? "▶" : "○"} ${i.text}`)
        .join(" / "),
    );
  } else if (event.kind === "thread.unchanged") {
    parts.push(
      event.dirty ? "作業場所に変更がないことを確認できませんでした" : "作業場所に変更はありません",
    );
  } else if (event.kind === "card.answered") {
    parts.push(
      `${event.card ?? ""}: ${typeof event.option === "number" ? `${event.option}. ${event.label ?? ""}` : "文で回答"}${typeof event.text === "string" ? `　${clip(event.text, 200)}` : ""}`,
    );
  } else {
    const body = event.text ?? event.question ?? event.reason ?? event.title ?? event.state ?? "";
    if (body) parts.push(clip(body, 200));
  }
  return parts.join("  ");
}

function logItem(event: Event): ConversationItem {
  return {
    kind: "log",
    seq: event.seq,
    at: event.at,
    eventKind: event.kind,
    text: eventSummary(event),
  };
}

function divider(
  event: { seq: number; at: string | null },
  text: string,
  tone: string | null = null,
  action: DividerAction | null = null,
): ConversationItem {
  return { kind: "divider", seq: event.seq, at: event.at, text, tone, action };
}

function message(
  event: Event,
  who: string,
  side: "left" | "right" = "left",
  tone: "relay" | "proxy" | null = null,
  undelivered = false,
): ConversationItem {
  return {
    kind: "message",
    seq: event.seq,
    at: event.at,
    who,
    replyable: event.origin === "agent" && event.vouched !== true,
    ...(typeof event.replyTo === "number" && { replyTo: event.replyTo }),
    side,
    text: String(event.text ?? ""),
    tone,
    tainted: Boolean(event.tainted),
    undelivered,
    ...(event.attachments?.length && { attachments: event.attachments }),
    ...(isQueueMessage(event) && { queue: event }),
  };
}

const MAX_MENTIONS = 3;
// Shorter titles match ordinary words too often to stand for a thread.
const MIN_TITLE_MATCH = 4;
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Threads a post names, by id (`t-xxxxxxxx`) or by its whole title, in order of first mention.
export function mentionedThreads(
  text: string,
  owners: ReadonlyMap<string, CardOwner>,
): ThreadMention[] {
  const found: { at: number; mention: ThreadMention }[] = [];
  for (const owner of owners.values()) {
    if (owner.role !== "thread" || owner.thread === "coord") continue;
    const byId = new RegExp(`(?<![\\w-])${escapeRegExp(owner.thread)}(?![\\w-])`).exec(text);
    const title = owner.title?.trim() ?? "";
    const byTitle = title.length >= MIN_TITLE_MATCH ? text.indexOf(title) : -1;
    const at = Math.min(byId ? byId.index : Infinity, byTitle >= 0 ? byTitle : Infinity);
    if (at !== Infinity)
      found.push({ at, mention: { thread: owner.thread, title: title || owner.thread } });
  }
  return found
    .sort((a, b) => a.at - b.at)
    .slice(0, MAX_MENTIONS)
    .map((f) => f.mention);
}

function withMentions(
  item: ConversationItem,
  owners: ReadonlyMap<string, CardOwner>,
): ConversationItem {
  if (item.kind !== "message") return item;
  const mentions = mentionedThreads(item.text, owners);
  return mentions.length ? { ...item, mentions } : item;
}

function isQueueMessage(event: Event): event is QueueMessage {
  return event.kind === "message" && typeof event.canWithdraw === "boolean";
}

function messageItem(event: Event, pending: ReadonlySet<number>, closed = false): ConversationItem {
  if (event.deliveryState === "withdrawn")
    return {
      ...logItem(event),
      kind: "log",
      eventKind: "取り下げ済み",
      ...(event.attachments?.length && { attachments: event.attachments }),
      text: String(event.text ?? ""),
    };
  const undelivered = isQueueMessage(event)
    ? event.deliveryState === "queued"
    : pending.has(event.seq);
  if (isNotice(event)) {
    const status = undelivered || event.deliveryState === "redelivering"
      ? closed ? "（未読のまま終了）" : "（次の再開時に配達・納品は止めません）"
      : "";
    return message(event, "調整役からの参考連絡" + status, "left", "relay");
  }
  if (event.origin === "human") return message(event, "あなた", "right", null, undelivered);
  if (event.origin === "agent" && event.vouched === true)
    return message(event, externalSender(event.from), "right", "proxy", undelivered);
  return message(event, `${event.from || "エージェント"} からの伝言`, "left", "relay", undelivered);
}

export const HANDOFF_SUFFIX = "の引き継ぎの文";

function handoffItem(event: Event, who: string): ConversationItem {
  return {
    kind: "handoff",
    seq: event.seq,
    at: event.at,
    summary: who + HANDOFF_SUFFIX,
    text: String(event.text ?? ""),
  };
}

function asideItem(
  event: Event,
  who: string,
  asides: ThreadResponse["asides"],
): ConversationItem[] {
  const text = event.kind === "turn.finished" && asides?.[event.seq];
  return text
    ? [{ kind: "aside", seq: event.seq, at: event.at, summary: who + "の返信ではない発言", text }]
    : [];
}

function cardItem(card: Card, owner: CardOwner): ConversationItem {
  return { kind: "card", seq: card.seq, at: null, card, owner };
}

function answerItem(
  card: Card,
  answer: NonNullable<Card["answered"]>,
  owner?: ThreadView,
): ConversationItem {
  return {
    kind: "answer",
    ...(owner?.role === "thread" && { owner }),
    seq: answer.seq,
    at: answer.at,
    question: clip(card.question, 80),
    text:
      answer.option === null
        ? (answer.text ?? "")
        : `${answer.option}. ${answer.label}${answer.text ? `\n${answer.text}` : ""}`,
  };
}

function reasonSuffix(event: Event): string {
  return event.reason ? `: ${event.reason}` : "";
}

function testNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((t) => typeof t?.file === "string" && typeof t?.name === "string")
    .map(
      (t: { file: string; name: string; count?: unknown }) =>
        `${t.file} › ${t.name}` + (typeof t.count === "number" ? `（これまで ${t.count} 回）` : ""),
    );
}

// A passing retry names the tests its first run failed: the same commit failed and then passed,
// so they are flaky, each with how many times that has happened so far.
function testsSuffix(event: Event): string {
  if (event.ok !== true) return "";
  const flaky = testNames(event.flakyTests);
  if (!flaky.length) return "";
  const rest = flaky.length > 2 ? ` ほか ${flaky.length - 2} 件` : "";
  // The ledger keeps up to 20 names a run; more failed beyond them.
  const beyond = event.retriedTestsMore === true ? "（記録の上限を超えて落ちたテストあり）" : "";
  return ` — 揺れているテスト: ${clip(flaky.slice(0, 2).join("、"), 160)}${rest}${beyond}`;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
function settingOf(event: Event): string {
  return coordinatorLabel({
    agent: stringOrNull(event.agent) ?? "",
    model: stringOrNull(event.model),
    effort: stringOrNull(event.effort),
  });
}

// Dividers for events that either conversation can carry. They say what happened; the ledger's
// event names stay in the detail log.
function notice(event: Event): ConversationItem {
  const reason = reasonSuffix(event);
  const path = `「${String(event.readPath ?? "資料")}」`;
  switch (event.kind) {
    case "thread.created":
      return divider(event, `スレッドを作成しました${event.title ? `　${event.title}` : ""}`);
    case "thread.handoff":
      return divider(event, "引き継ぎ先を記録しました　" + String(event.to ?? ""));
    case "thread.started":
      return divider(event, "作業を開始しました");
    case "thread.deferred":
      return divider(event, "SSH 鍵の解錠を待つため、開始を見合わせました");
    case "thread.base":
      return divider(event, `作業の起点を決めました${branchSuffix(event)}`);
    case "thread.target":
      return divider(event, `取り込み先を変更しました${branchSuffix(event)}`);
    case "thread.sync":
      return divider(event, "調整役がデフォルトブランチを作業ブランチに取り込むよう依頼しました");
    case "thread.interrupt":
    case "coord.interrupt":
      return divider(event, "届いた投稿を渡すため、作業中のターンに割り込みました");
    case "message.rerouted":
      return divider(event, `届け待ちの投稿を新しいスレッドへ移します　${event.title ?? ""}`);
    case "discard.proposed":
      return divider(event, `調整役が作業ブランチを捨てて閉じる案を出しました${reason}`);
    case "discard.approved":
      return divider(event, "本人が閉じる案を承認しました。削除前に作業ブランチを再確認します");
    case "discard.rejected":
      return divider(event, "閉じる案は却下されました。納品前確認は残ります");
    case "discard.stopped":
      return divider(event, String(event.reason || "閉じる処理を停止しました"), "failed");
    case "delivery.hold.refused":
      return divider(event, `納品前確認の申請を受け付けませんでした${reason}`);
    case "delivery.hold":
      return divider(
        event,
        event.hold
          ? `納品前確認（${holdSource(event)}）${reason}`
          : `納品前確認を解除しました${reason}`,
      );
    case "taint.cleared":
      return divider(event, `本人が外部参照の印を取り消しました${reason}`);
    case "delivery.publishing":
      return divider(event, "デフォルトブランチへの取り込みを開始しました");
    case "delivery.approved":
      return divider(
        event,
        event.inheritedFrom
          ? "衝突解消後の検査と点検を経て承認を引き継ぎました" + reason
          : event.auto === true
            ? "納品を自動で承認しました"
            : "納品が承認されました",
      );
    case "delivery.prepare":
      return event.waiting === true
        ? divider(event, `納品案を準備できず、待っています${reason}`, "pending")
        : divider(event, "納品案を準備できました");
    case "delivery.progress": {
      const stage = String(event.stage);
      const label = Object.hasOwn(DELIVERY_STAGES, stage)
        ? DELIVERY_STAGES[stage as keyof typeof DELIVERY_STAGES][0]
        : "状況を更新";
      return divider(event, `納品の状況　${deliveryText(label)}${reason}`);
    }
    case "delivery.gate":
      return divider(event, `自動納品を見送りました${reason}`, "pending");
    case "delivery.deferred":
      return divider(event, `デフォルトブランチとの衝突の展開を見送っています${reason}`, "pending");
    case "resolution.check":
      return divider(event, "点検役が承認時と衝突解消後の比較結果を報告しました");
    case "delivery.resolution":
      return divider(event, "承認時と衝突解消後の差分と判定結果を記録しました");
    case "delivery.rechecked":
      return divider(event, "承認済みの納品案に変わりがないことを確かめました");
    case "delivery.audit":
      return event.complete === true
        ? divider(event, "納品と後始末の完了を確かめました", "ok")
        : divider(event, `納品か後始末が残っています${reason}`, "pending");
    case "read.refused":
      return divider(event, `資料${path}を渡せませんでした${reason}`, "failed");
    case "read.revoked":
      return divider(event, `資料${path}の読み取り許可を取り消しました`);
    case "file.put": {
      // The shelf path carries the owner directory; older events may leave it out.
      const file = String(event.path ?? "");
      const shelf = file.startsWith(`${event.thread}/`) ? file : `${event.thread}/${file}`;
      return divider(
        event,
        `ファイルを保存しました。保存先　${shelf}${event.bytes ? `（${event.bytes} bytes）` : ""}`,
        null,
        file ? { kind: "file", path: shelf } : null,
      );
    }
    case "memory.delete.requested":
      return divider(event, `記憶の削除依頼　${event.topic ?? ""}`);
    case "memory.proposed":
      return divider(
        event,
        `記憶の提案　${event.topic ?? ""}（${event.op === "append" ? "追記" : "置き換え"}）`,
      );
    case "memory.accepted":
    case "memory.applied":
    case "memory.rejected":
    case "memory.deleted": {
      const label = {
        "memory.accepted": "記憶の承認",
        "memory.applied": "記憶へ反映",
        "memory.rejected": "記憶の却下",
        "memory.deleted": "記憶の削除",
      }[event.kind];
      return divider(event, `${label}${event.topic ? `: ${event.topic}` : ""}`);
    }
    case "policy.changed":
      return divider(event, "プロジェクトの設定が変わりました");
    case "verify.changed":
      return divider(event, "検査の設定が変わりました");
    case "project.archived":
      return divider(event, "プロジェクトをアーカイブしました");
    case "project.unarchived":
      return divider(event, "プロジェクトのアーカイブを解除しました");
  }
  // A newer hub can record events this page does not know yet.
  const body = event.text ?? event.question ?? event.title ?? event.reason;
  return divider(event, `この画面が対応していない記録${body ? `　${clip(body, 200)}` : ""}`);
}

function branchSuffix(event: Event): string {
  return event.targetRef ? `: ${String(event.targetRef).replace(/^refs\/heads\//, "")}` : "";
}

function coordinatorEvent(
  event: Event,
  owners: ReadonlyMap<string, CardOwner & Pick<ThreadView, "createdSeq">>,
  pending: ReadonlySet<number>,
  request: PendingRequestItem | undefined,
  coord: ThreadView,
  block?: DiagnosticBlock | null,
): ConversationItem | null {
  switch (event.kind) {
    case "preview.requested":
    case "preview.started":
    case "preview.finished":
    case "preview.waiting":
      return null;
    case "file.put":
      return event.preview === undefined ? notice(event) : null;
    case "message":
      return withMentions(messageItem(event, pending), owners);
    case "reply":
    case "post":
      return withMentions(message(event, "調整役"), owners);
    case "handoff":
      return handoffItem(event, "調整役");
    case "report": {
      const state = String(event.state ?? "");
      if (!REPORT_DIVIDER_STATES.has(state) && !(state === "blocked" && !event.card))
        return logItem(event);
      const about = String(event.about ?? "");
      const notice = event.readNotice as ThreadView["readNotice"];
      const name = owners.get(about)?.title || about || "スレッド";
      return divider(
        event,
        // Only a blocked report without a card reaches here.
        `${name} が「${displayLabel(notice?.state ?? (state === "blocked" ? String(event.displayState ?? "unknown_wait") : state))}」になりました`,
        state,
        about ? { kind: "thread", thread: about, label: name } : null,
      );
    }
    case "thread.requested": {
      const agent = stringOrNull(event.agent);
      const title = String(event.title || agent || "");
      return divider(event, "調整役がスレッドを手配　" + title, null, {
        kind: "thread-request",
        ...(request && {
          wait: requestLabels[request.reason] + "。" + requestNext[request.reason],
        }),
        title,
        agent,
      });
    }
    case "protocol.rejected":
      if (event.feedback !== true) return logItem(event);
      return divider(
        event,
        coordinatorRejection(event, owners.get(String(event.target))?.title, coord, block),
        "failed",
      );
    case "thread.refused":
      return divider(event, `スレッドの手配が見送られました${reasonSuffix(event)}`, "failed");
    case "review.images.skipped": {
      const title = stringOrNull(event.title);
      const skipped = Array.isArray(event.skipped) ? event.skipped.map(String) : [];
      return divider(
        event,
        `レビュー依頼${title ? `「${title}」` : ""}で、外部資料を参照したスレッド${skipped.length ? " " + skipped.join("、") + " " : ""}の画像を自動添付から外しました`,
      );
    }
    case "coordinator.failed":
      return divider(event, `調整役が失敗しました${reasonSuffix(event)}`, "failed");
    case "coordinator.paused":
      return divider(event, `調整役が一時停止しました${reasonSuffix(event)}`, "paused");
    case "coordinator.renewed":
      return divider(
        event,
        event.reason === "switch"
          ? `調整役が ${settingOf(event)} で引き継ぎました`
          : "調整役が起動しました",
      );
    case "coordinator.configured":
      return divider(event, `調整役を ${settingOf(event)} に切り替えます（次に動くときから）`);
    case "thread.created":
      if (event.thread === "coord") return divider(event, "調整役が起動しました");
      // The inbox supplies this thread's own row, with its name and current state.
      if (owners.get(String(event.thread))?.createdSeq === event.seq) return null;
      break;
    case "wake.failed":
      return divider(event, `調整役を起動できませんでした${reasonSuffix(event)}`, "failed");
    case "ask":
      // The inbox supplies cards together with the owner's current state.
      return null;
    case "card.withdrawn": {
      const owner = String(event.thread ?? "");
      const name =
        owner === "coord" ? "調整役" : owners.get(owner)?.title || owner || "スレッド";
      return divider(
        event,
        `${name}が質問 ${String(event.card)} を取り下げました${reasonSuffix(event)}`,
      );
    }
    case "verify.finished":
    case "verify.skipped": {
      const thread = String(event.about);
      const name = owners.get(thread)?.title || thread;
      const action = { kind: "thread", thread, label: name } as const;
      if (event.kind === "verify.skipped")
        return divider(event, `${name} の検査は未実行`, "failed", action);
      // A retried run says so, so a pass after a failure is never read as the first result.
      const again = typeof event.retry === "number" ? "（やり直し）" : "";
      // Test names make the row long. A linked divider is a one-line row that shrinks the name
      // and lets the text run under the time, so a row with tests drops the link and wraps.
      const tests = testsSuffix(event);
      const link = tests ? null : action;
      if (event.ok === true)
        return divider(event, `${name} の検査${again} 通過${tests}`, "ok", link);
      const exit = event.exitCode == null ? "" : `（exit ${event.exitCode}）`;
      const reason = event.reason ? ": " + verifyReason(String(event.reason)) : "";
      const text = `${name} の検査${again} 失敗${exit}${reason}${tests}`;
      return divider(event, text, "failed", link && reason ? { ...link, wrap: true } : link);
    }
    case "verify.retry": {
      const thread = String(event.about);
      const name = owners.get(thread)?.title || thread;
      const id = event.commit;
      const commit = typeof id === "string" ? `（${id.slice(0, 8)}）` : "";
      // The failure it repeats is the result just above; the reason says why it may be a fluke.
      // No thread link: a linked divider is a one-line row that shrinks the name and lets a long
      // reason run under the time. This plain one wraps, and the result rows still link.
      return divider(
        event,
        `${name} の検査を、調整役が同じコミット${commit}でやり直します（前回は失敗）${reasonSuffix(event)}`,
        "pending",
      );
    }
    case "verify.started":
    case "verify.waiting":
      return logItem(event);
    case "ci.status": {
      const branch = String(event.branch ?? "");
      const run = `GitHub CI（${branch}・${String(event.workflow)}）`;
      if (event.status === "failed") return divider(event, `${run}が失敗`, "failed");
      if (event.status === "recovered") return divider(event, `${run}が緑に戻りました`, "ok");
      if (event.status === "unreadable") {
        const text = `GitHub CI（${branch}）の結果を読めません${reasonSuffix(event)}`;
        return divider(event, text, "failed");
      }
      return logItem(event);
    }
  }
  return INTERNAL_EVENTS.has(event.kind) ? logItem(event) : notice(event);
}

// A line that only says where a thread or its check stands, or folds words that were no reply. What may need a person stays out:
// a notice with its own button, a request still waiting to start, and a failure or pause that
// names no thread (the coordinator's own, a refused instruction, a red CI run).
function isStatusLine(item: ConversationItem): boolean {
  if (item.kind === "aside") return true;
  if (item.kind !== "divider") return false;
  const { action, tone } = item;
  if (action?.kind === "thread") return true;
  if (action?.kind === "thread-request") return !action.wait;
  return action === null && tone !== null && tone !== "failed" && tone !== "paused";
}

// Splits a conversation into blocks: neighbouring status lines share one, all else stands alone.
export function statusRuns(items: readonly ConversationItem[]): ConversationItem[][] {
  const blocks: ConversationItem[][] = [];
  let run: ConversationItem[] | null = null;
  for (const item of items) {
    const status = isStatusLine(item);
    if (status && run) run.push(item);
    else {
      const block = [item];
      blocks.push(block);
      run = status ? block : null;
    }
  }
  return blocks;
}

// What a folded run says about its lines, the ones worth opening it for first.
const RUN_LABELS = {
  failed: "失敗",
  paused: "一時停止",
  review_ready: "確認待ち",
  waiting: "待機",
  done: "完了",
  ok: "通過",
  created: "作成",
  requested: "作成依頼",
  aside: "返信以外の発言",
} as const;
export type RunCount = { key: keyof typeof RUN_LABELS; label: string; count: number };

function runKey(item: ConversationItem): RunCount["key"] {
  if (item.kind === "aside") return "aside";
  if (item.kind !== "divider" || item.action?.kind === "thread-request") return "requested";
  switch (item.tone) {
    case null:
      return "created";
    case "failed":
    case "paused":
    case "review_ready":
    case "done":
    case "ok":
      return item.tone;
    default:
      return "waiting";
  }
}

export function runCounts(run: readonly ConversationItem[]): RunCount[] {
  const counts = new Map<RunCount["key"], number>();
  for (const item of run) counts.set(runKey(item), (counts.get(runKey(item)) ?? 0) + 1);
  return (Object.keys(RUN_LABELS) as RunCount["key"][]).flatMap((key) => {
    const count = counts.get(key);
    return count ? [{ key, label: RUN_LABELS[key], count }] : [];
  });
}

function conversation(
  items: ConversationItem[],
  view: ThreadResponse["view"],
  showDetail: boolean,
): Conversation {
  return {
    items: showDetail ? items : items.filter((item) => item.kind !== "log"),
    working: view.state === "working",
    progress: view.progress,
    undeliveredCount: (view.undelivered ?? []).length,
  };
}

export function coordinatorTimeline(
  inbox: Pick<InboxResponse, "threads" | "approvalThreads">,
  { view, events, asides }: Pick<ThreadResponse, "view" | "events" | "asides">,
  showDetail = false,
  diagnostic?: Pick<DiagnosticsResponse["coordinator"], "pendingRequests" | "block">,
): Conversation & { waitingCards: Card[]; waitingDeliveries: string[] } {
  const owners = new Map(inbox.threads.map((t) => [t.thread, t]));
  const pending = new Set((view.undelivered ?? []).map((e) => e.seq));
  const items: ConversationItem[] = [];
  const waitingCards: Card[] = [];
  const waitingDeliveries: string[] = [];
  const approvals = inbox.approvalThreads && new Set(inbox.approvalThreads);
  const list = listed(events);
  const waiting = new Map(diagnostic?.pendingRequests.map((r) => [r.seq, r]));
  // The conversation can refresh before the diagnostics response.
  if (waiting.size) {
    for (const owner of inbox.threads)
      if (owner.requestSeq != null) waiting.delete(owner.requestSeq);
    for (const item of list) if (item.kind === "thread.refused") waiting.delete(Number(item.about));
  }
  for (const event of list) {
    const item = coordinatorEvent(
      event,
      owners,
      pending,
      waiting.get(event.seq),
      view,
      diagnostic?.block,
    );
    if (item) items.push(item);
    items.push(...asideItem(event, "調整役", asides));
  }

  for (const owner of inbox.threads) {
    if (
      owner.role === "thread" &&
      owner.thread !== "coord" &&
      typeof owner.createdSeq === "number"
    ) {
      items.push(
        divider(
          { seq: owner.createdSeq, at: owner.createdAt },
          THREAD_CREATED_PREFIX +
            (owner.title || owner.thread) +
            (owner.agent ? `（${owner.agent}）` : ""),
          null,
          { kind: "thread", thread: owner.thread, label: owner.title || owner.thread },
        ),
      );
    }
    for (const card of owner.cards) {
      items.push(cardItem(card, owner));
      if (card.answered) items.push(answerItem(card, card.answered, owner));
      if (isCardAnswerable(card, owner)) waitingCards.push(card);
    }
  }
  // A delivery waiting for approval follows the report that the thread became ready, the way a
  // thread's card follows its ask; without such a report it sits at the end.
  const deliveries = inbox.threads.filter(
    (owner) =>
      awaitsDeliveryApproval(owner) ||
      owner.delivery?.owner === "hub" ||
      // Back with the coordinator: the card stays and says why it cannot be approved yet.
      // The inbox keeps recheck only where the decision list shows it (awaitsRecheck).
      (owner.role === "thread" && !!owner.branch && !!owner.delivery?.recheck) ||
      (owner.delivery?.automation?.state === "waiting" && !!owner.delivery.review) ||
      // The hub takes it in alone: one quiet line says what it waits for.
      (owner.role === "thread" && !!owner.branch && !!owner.delivery?.auto),
  );
  deliveries.forEach((owner, index) => {
    const report = list.findLast((e) => e.kind === "report" && e.about === owner.thread);
    items.push({
      kind: "delivery",
      seq: report ? report.seq + 0.5 : Number.MAX_SAFE_INTEGER - deliveries.length + index,
      at: null,
      owner,
    });
    if (awaitsDeliveryApproval(owner) && (!approvals || approvals.has(owner.thread)))
      waitingDeliveries.push(owner.thread);
  });
  if (!owners.has("coord")) {
    for (const card of view.cards ?? []) {
      items.push(cardItem(card, view));
      if (card.answered) items.push(answerItem(card, card.answered));
      if (isCardOpen(card)) waitingCards.push(card);
    }
  }
  items.sort((a, b) => a.seq - b.seq);
  waitingCards.sort((a, b) => a.seq - b.seq);
  return { ...conversation(items, view, showDetail), waitingCards, waitingDeliveries };
}

const threadName = (view: ThreadView) => (view.agent ? `スレッド（${view.agent}）` : "スレッド");

function threadEvent(
  event: Event,
  view: ThreadResponse["view"],
  cards: ReadonlyMap<string, Card>,
  pending: ReadonlySet<number>,
): ConversationItem[] {
  const agentName = threadName(view);
  switch (event.kind) {
    case "preview.requested":
      return [divider(event, "画面の撮影を依頼しました")];
    case "preview.waiting":
      return [divider(event, "ほかの検査が終わるまで、画面の検査の開始を待っています", "pending")];
    case "preview.started":
      return [divider(event, "画面の検査を開始しました。撮影結果を待っています", "pending")];
    case "preview.finished":
      if (event.ok === true)
        return [message({ ...event, text: "画面の検査に通り、撮影しました" }, "途中撮影")];
      return [
        divider(event, "画面を撮影できませんでした" + clip(reasonSuffix(event), 240), "failed"),
      ];
    case "file.put":
      // The result already includes the image. Keep the shelf receipt in the detailed log.
      return [event.preview === undefined ? notice(event) : logItem(event)];
    case "thread.created": {
      const items = [divider(event, `スレッド作成${event.agent ? `（${event.agent}）` : ""}`)];
      if (event.briefHead)
        items.push({ kind: "brief", seq: event.seq, at: event.at, text: String(event.briefHead) });
      return items;
    }
    case "message":
      return [messageItem(event, pending, view.state === "done")];
    case "post":
    case "reply":
      return [message(event, agentName)];
    case "handoff":
      return [handoffItem(event, agentName)];
    case "ask": {
      const card = cards.get(`c-${event.seq}`);
      return [card ? cardItem(card, view) : logItem(event)];
    }
    case "card.answered": {
      const items: ConversationItem[] = [];
      const card = cards.get(String(event.card));
      if (card?.answered) items.push(answerItem(card, card.answered));
      items.push(
        pending.has(event.seq)
          ? divider(event, `${event.card ?? "質問"} への回答は${UNDELIVERED_LABEL}`, "pending")
          : logItem(event),
      );
      return items;
    }
    case "card.withdrawn":
      return [
        divider(event, `質問 ${String(event.card)} を取り下げました${reasonSuffix(event)}`),
      ];
    case "report": {
      const state = String(event.state ?? "");
      if (!REPORT_DIVIDER_STATES.has(state)) return [logItem(event)];
      return [
        divider(
          event,
          `状態が「${stateLabel(state)}」になりました`,
          state,
          state === "review_ready" ? { kind: "diff" } : null,
        ),
      ];
    }
    case "thread.reviewed":
      return [
        divider(
          event,
          "調整役確認済み　" + String(event.head).slice(0, 8) + "　" + String(event.checks),
          "ok",
        ),
      ];
    case "verify.prioritize":
      return [divider(event, "調整役が検査を先頭に回しました" + reasonSuffix(event))];
    case "thread.closed":
      if (event.verdict === "discarded" && event.cleaned === true)
        return [divider(event, "作業ブランチと作業場所を削除して閉じました。棚のファイルは残ります", "done")];
      if (event.handedTo)
        return [
          divider(event, "引き継ぎ済み → " + String(event.handedTo) + reasonSuffix(event), "done"),
        ];
      return [
        divider(
          event,
          event.unchanged
            ? "変更なしで完了" + reasonSuffix(event)
            : event.from === "coord"
              ? `調整役が失敗したスレッドを閉じました。理由　${String(event.reason)}`
              : `スレッドを閉じました（結果　${verdictLabel(event.verdict == null ? null : String(event.verdict))}）`,
          "done",
        ),
      ];
    case "thread.failed":
      return [divider(event, `スレッドが失敗しました${reasonSuffix(event)}`, "failed")];
    case "thread.paused":
      return [divider(event, `一時停止しました${reasonSuffix(event)}`, "paused")];
    case "wake.failed":
      return [divider(event, `起動できませんでした${reasonSuffix(event)}`, "failed")];
  }
  return [INTERNAL_EVENTS.has(event.kind) ? logItem(event) : notice(event)];
}

export function threadTimeline(
  { view, events, asides }: Pick<ThreadResponse, "view" | "events" | "asides">,
  showDetail = false,
): Conversation {
  const pending = new Set((view.undelivered ?? []).map((e) => e.seq));
  for (const notice of view.notices ?? []) pending.add(notice.seq);
  const cards = new Map((view.cards ?? []).map((card) => [card.card, card]));
  const items = listed(events).flatMap((e) => [
    ...threadEvent(e, view, cards, pending),
    ...asideItem(e, threadName(view), asides),
  ]);
  return conversation(items, view, showDetail);
}
