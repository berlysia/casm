import { MessageAttachments } from "./Attachments.tsx";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  CornerUpLeft,
  FileDiff,
  FileText,
  FolderOpen,
  Loader2,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import type { ThreadResponse } from "../types.ts";
import { useOutgoingMessages, useQueueControl, useReply } from "./Composer.tsx";
import { readingPosition, rememberRow } from "./ChatScroll.tsx";
import { DeliveryApproval } from "./DeliveryApproval.tsx";
import { SectionButton, ThreadProcessingBadge, ThreadStateBadge } from "./ThreadOperation.tsx";
import { SanitizedContent, type LinkId } from "./SanitizedContent.tsx";
import { idTargets, type IdTarget } from "./model/links.ts";
import { useStatus } from "./Shell.tsx";
import {
  actionError,
  errorText,
  historyPageSize,
  loadOlder,
  projectKey,
  shelfQuery,
  answerCard,
  answeredText,
  threadQuery,
} from "./data.ts";
import { CardWords, cardWords } from "./CardWords.tsx";
import {
  cardNote,
  cardOptions,
  isCardAnswerable,
  isCoordinator,
  takesText,
} from "./model/cards.ts";
import { needsAction, shortReason, type DeliveryDiagnostic } from "./model/diagnostics.ts";
import { postHash, postSeq, projectBase } from "./model/routes.ts";
import { chatTime, clip, formatTime } from "./model/text.ts";
import {
  runCounts,
  statusRuns,
  THREAD_CREATED_PREFIX,
  type Conversation,
  type ConversationItem,
  type DividerAction,
  type ThreadMention,
} from "./model/timeline.ts";
import {
  AsyncButton,
  Badge,
  Button,
  Card,
  Icon,
  IdText,
  PendingContent,
  StateBadge,
} from "./ui/index.tsx";
import { RetiredShot, useLibrary } from "./Library.tsx";
import { useThreadOperation, useWorkspace } from "./workspace-context.ts";

export function DetailToggle({
  checked,
  change,
}: {
  checked: boolean;
  change: (value: boolean) => void;
}) {
  return (
    <label className="toggle-label">
      <input
        type="checkbox"
        className="accent-[var(--accent)] rounded"
        checked={checked}
        onChange={(e) => change(e.target.checked)}
      />
      <span>詳細ログを表示</span>
    </label>
  );
}

function Time({ at }: { at: string | null }) {
  return at ? (
    <time className="msg-time" dateTime={at} title={formatTime(at)}>
      {chatTime(at)}
    </time>
  ) : null;
}

// The right end of every line between the messages. The time comes last, so it stands at the same
// place whatever the text before it and whether or not the line has a number.
function RowStamp({ at, permalink }: { at: string | null; permalink?: ReactNode }) {
  return (
    <span className="row-stamp">
      {permalink}
      <Time at={at} />
    </span>
  );
}

function OpenShelfFile({ path }: { path: string }) {
  const { open } = useLibrary();
  const { project } = useWorkspace();
  const retired = useQuery(shelfQuery(project)).data?.retired?.[path];
  if (retired) return <RetiredShot commit={retired} />;
  return (
    <AsyncButton variant="secondary" size="xs" onClick={() => open("shelf", path)}>
      <FolderOpen className="size-3" aria-hidden="true" />
      <span>開く</span>
    </AsyncButton>
  );
}

function OpenThread({ id }: { id: string }) {
  const { openThread } = useWorkspace();
  return (
    <AsyncButton
      variant="secondary"
      size="xs"
      className="btn-open-thread"
      onClick={() => openThread(id)}
    >
      <span>スレッドを開く</span>
      <ArrowUpRight className="size-3" aria-hidden="true" />
    </AsyncButton>
  );
}

function ThreadLink({ id, label, className }: { id: string; label: string; className: string }) {
  const { openThread } = useWorkspace();
  return (
    <AsyncButton
      variant={null}
      size={null}
      className={`thread-link ${className}`}
      title={label}
      onClick={() => openThread(id)}
    >
      {label}
    </AsyncButton>
  );
}

function AnswerStatus({ item }: { item: Extract<ConversationItem, { kind: "answer" }> }) {
  const { diagnosticByThread } = useWorkspace();
  const { owner, seq } = item;
  if (!owner) return null;
  const pending = owner.undelivered.some((e) => e.seq === seq);
  const delivered = diagnosticByThread.get(owner.thread)?.deliveredAt[seq];
  return (
    <div className="msg-meta answer-status mt-1 max-w-full" role="status">
      {pending ? <span>回答は配達待ち</span> : delivered && <span>回答を配達済み</span>}
      <ThreadLink
        id={owner.thread}
        label={owner.title || owner.thread}
        className="answer-status-title"
      />
      <ThreadStateBadge thread={owner} />
    </div>
  );
}

function ThreadCreated({
  item,
  action,
}: {
  item: Extract<ConversationItem, { kind: "divider" }>;
  action: Extract<DividerAction, { kind: "thread" }>;
}) {
  const { diagnosticByThread } = useWorkspace();
  const { label: processing } = useThreadOperation(action.thread);
  const agent = item.text.slice(THREAD_CREATED_PREFIX.length + action.label.length).slice(1, -1);
  // The ledger only says the thread was created. Whether it runs comes from the shared state.
  const state = diagnosticByThread.get(action.thread)?.display.state;
  return (
    <div role="separator" className="sys-divider thread-start">
      <div className="sys-body thread-start-row">
        <span className="sys-text">
          <span className="thread-start-label">
            <span className="max-[420px]:sr-only">スレッド</span>作成
            <span className="sr-only">　</span>
          </span>
          <ThreadLink id={action.thread} label={action.label} className="thread-start-title" />
          <span className="thread-start-agent" title={action.thread}>
            {agent ? (
              <>
                <span className="max-[420px]:sr-only">（</span>
                {agent}
                <span className="max-[420px]:sr-only">）</span>
              </>
            ) : (
              action.thread
            )}
          </span>
          <ThreadProcessingBadge id={action.thread} />
        </span>
        {state && !processing && <StateBadge state={state} />}
        <RowStamp at={item.at} />
      </div>
    </div>
  );
}

function ThreadRequested({
  action: { title, agent, wait },
  at,
}: {
  action: Extract<DividerAction, { kind: "thread-request" }>;
  at: string | null;
}) {
  return (
    <details className="thread-start-request">
      <summary className="sys-body thread-start-row">
        <Icon glyph={ChevronDown} />
        <span className="thread-start-label">{wait ? "作成待ち" : "作成依頼"}</span>
        <span className="thread-start-title">{title}</span>
        {agent && <span className="thread-start-agent">{agent}</span>}
        <RowStamp at={at} />
        {wait && <span className="thread-start-wait">{wait}</span>}
      </summary>
      <p>{title}</p>
    </details>
  );
}

// Puts the thread's name inside the notice as the link, so the notice needs no separate button.
function DividerText({ text, action }: { text: string; action: DividerAction | null }) {
  const at = action?.kind === "thread" && action.label ? text.indexOf(action.label) : -1;
  if (action?.kind !== "thread" || at < 0)
    return (
      <span className="sys-text">
        <IdText text={text} />
      </span>
    );
  return (
    <span className="sys-text">
      {at > 0 && <span>{text.slice(0, at)}</span>}
      <ThreadLink id={action.thread} label={action.label} className="sys-thread-title" />
      <span>{text.slice(at + action.label.length)}</span>
      <ThreadProcessingBadge id={action.thread} />
    </span>
  );
}

// Thread and card ids in a post open what they name; an unanswered question says so.
function useIdLinks(main: boolean): LinkId {
  const { inbox, diagnosticByThread, openThread, jumpCard } = useWorkspace();
  // The workspace makes new functions on each render, and the inbox on each refresh. A post
  // renders its text again only when a link in it would show something else.
  const actions = useRef({ openThread, jumpCard });
  useLayoutEffect(() => {
    actions.current = { openThread, jumpCard };
  });
  const key = useMemo(
    () => idTargets(inbox.threads, (thread) => diagnosticByThread.get(thread)?.display.state),
    [inbox.threads, diagnosticByThread],
  );
  const targets = useMemo(() => JSON.parse(key) as Record<string, IdTarget>, [key]);
  return useCallback(
    (id: string) => {
      const target = Object.hasOwn(targets, id) ? targets[id]! : null;
      if (!target) return null;
      return {
        label: target.label,
        open: target.kind === "card" && target.open,
        badge: target.badge,
        go: () =>
          target.kind === "thread"
            ? void actions.current.openThread(target.id)
            : actions.current.jumpCard(target.id, !main),
      };
    },
    [targets, main],
  );
}

// The post's number; pressing it copies the address that opens this post and lights it up.
function PostLink({ owner, seq }: { owner: string; seq: number }) {
  const { project } = useWorkspace();
  const say = useStatus();
  const copy = async () => {
    const url = new URL(postHash(project, owner, seq), window.location.href).href;
    try {
      await navigator.clipboard.writeText(url);
      say(`投稿 #${seq} へのリンクをコピーしました`, "ok");
    } catch {
      say(`リンクをコピーできませんでした　${url}`, "error");
    }
  };
  return (
    <button
      type="button"
      className="post-link id-text"
      title={`投稿 #${seq} へのリンクをコピー`}
      aria-label={`投稿 #${seq} へのリンクをコピー`}
      onClick={() => void copy()}
    >
      #{seq}
    </button>
  );
}

function MentionedThreads({ mentions }: { mentions: readonly ThreadMention[] }) {
  const { openThread } = useWorkspace();
  return mentions.map((m) => (
    <AsyncButton
      key={m.thread}
      variant={null}
      size={null}
      className="open-mention"
      title={`スレッド「${m.title}」を開く`}
      aria-label={`スレッド「${m.title}」を開く`}
      onClick={() => openThread(m.thread)}
    >
      <ArrowUpRight className="size-3" aria-hidden="true" />
      <span className="open-mention-label">{clip(m.title, 18)}</span>
    </AsyncButton>
  ));
}

function Question({
  item: { card, owner },
  main,
}: {
  item: Extract<ConversationItem, { kind: "card" }>;
  main: boolean;
}) {
  const { archived, project, signing, setSigning, passkey, threadSwitching } = useWorkspace();
  const linkId = useIdLinks(main);
  // 0: the answer is the person's words alone.
  const [answering, setAnswering] = useState<number>();
  const [words, setWords] = useState("");
  const { locked } = useThreadOperation(owner.thread);
  const say = useStatus();
  const cache = useQueryClient();
  const active = useRef<AbortController | null>(null);
  const answerable = isCardAnswerable(card, owner);
  const disabled =
    archived || locked || signing || answering !== undefined || (!main && threadSwitching);
  // A ledger update can withdraw this question during the challenge or the native prompt.
  useLayoutEffect(() => () => active.current?.abort(), [answerable]);
  const writable = answerable && takesText(card);
  const answer = async (option: number) => {
    if (!answerable || disabled || passkey.current) return;
    const text = writable ? cardWords(words) : undefined;
    if (option === 0 && text === undefined) return;
    const controller = new AbortController();
    passkey.current = active.current = controller;
    setAnswering(option);
    setSigning(true);
    if (card.irreversible !== false) say("passkey で確かめています…", "progress");
    const base = `${projectBase(project)}/cards/${encodeURIComponent(card.card)}`;
    try {
      const result = await answerCard(
        base,
        card,
        { ...(option > 0 && { option }), ...(text !== undefined && { text }) },
        controller.signal,
      );
      active.current = null;
      setWords("");
      say(answeredText(result), "ok");
    } catch (error) {
      if (
        controller.signal.aborted &&
        (error === controller.signal.reason ||
          (error instanceof DOMException && error.name === "AbortError"))
      )
        say("");
      else say(actionError("回答を送信できませんでした。", error), "error");
    } finally {
      active.current = passkey.current = null;
      setSigning(false);
      await cache.invalidateQueries({ queryKey: projectKey(project) });
      setAnswering(undefined);
    }
  };
  const coordinator = isCoordinator(owner);
  const note = cardNote(card, owner);
  return (
    <div className="msg msg-left msg-card" data-card={card.card}>
      <Card
        className={
          answerable
            ? ""
            : `card-closed${card.answered ? " is-answered" : ""}${card.withdrawn ? " is-withdrawn" : ""}`
        }
      >
        <div className="card-meta">
          <div className="marks">
            {main &&
              (coordinator ? (
                <Badge tone="amber">
                  {card.origin === "hub" ? "確認カード" : "調整役からの質問"}
                </Badge>
              ) : (
                <>
                  <strong className="card-owner">{owner.title || owner.thread}</strong>
                  {owner.title && owner.title !== owner.thread && (
                    <Badge tone="subtle" className="id-text">
                      {owner.thread}
                    </Badge>
                  )}
                  <ThreadStateBadge thread={owner} />
                </>
              ))}
            <Badge tone="subtle" className="id-text">
              {card.card}
            </Badge>
            {main && <ThreadProcessingBadge id={owner.thread} />}
          </div>
          {main && !coordinator && <OpenThread id={owner.thread} />}
        </div>
        <SanitizedContent className="card-question" text={card.question} linkId={linkId} />
        {note && (
          <p className={card.answered ? "card-note card-note-answered" : "card-note"}>{note}</p>
        )}
        {card.answered?.text && (
          <blockquote className="card-answer-text" aria-label="あなたの自由記述">
            {card.answered.text}
          </blockquote>
        )}
        <div className="option-list">
          {cardOptions(card).map((option) => {
            const label = `${option.number}. ${option.label}${option.recommended ? "（推奨）" : ""}`;
            return (
              <div
                key={option.number}
                className={
                  answerable
                    ? "option-item"
                    : `option-item option-static${option.chosen ? " is-chosen" : ""}`
                }
              >
                {answerable ? (
                  <button
                    type="button"
                    disabled={disabled}
                    aria-busy={answering === option.number || undefined}
                    className={option.recommended ? "option-btn recommended" : "option-btn"}
                    title={option.consequence}
                    onClick={() => answer(option.number)}
                  >
                    {answering === option.number ? (
                      <PendingContent>回答中…</PendingContent>
                    ) : (
                      label
                    )}
                  </button>
                ) : (
                  <div className="option-static-label">
                    {option.chosen && "✓ "}
                    {label}
                  </div>
                )}
                <div className="option-consequence">{option.consequence}</div>
              </div>
            );
          })}
        </div>
        {writable && (
          <CardWords
            card={card.card}
            value={words}
            onChange={setWords}
            onSubmit={() => void answer(0)}
            disabled={disabled}
            pending={answering === 0}
          />
        )}
      </Card>
    </div>
  );
}

function MessageBubble({
  item: {
    text,
    side = "right",
    who = "あなた",
    tone,
    at = null,
    undelivered,
    mentions,
    attachments,
    queue,
  },
  children,
  sending = false,
  reason,
  deliveredAt,
  recorded = false,
  onReply,
  main = false,
  permalink,
}: {
  item: Partial<Extract<ConversationItem, { kind: "message" }>> & { text: string };
  children?: ReactNode;
  sending?: boolean;
  reason?: string;
  deliveredAt?: string | undefined;
  recorded?: boolean;
  onReply?: (() => void) | undefined;
  main?: boolean;
  permalink?: ReactNode;
}) {
  const linkId = useIdLinks(main);
  const receiptAt =
    !undelivered && deliveredAt && (!queue || queue.deliveryState === "delivered")
      ? deliveredAt
      : null;
  const postedAt = receiptAt && chatTime(at) === chatTime(receiptAt) ? null : at;
  const pendingLabel =
    (undelivered || recorded) &&
    `${queue?.interrupt ? "割り込みの届け待ち" : "届け待ち"}（${reason ?? "配達待ち"}）`;
  const deliveryLabel =
    queue?.deliveryState === "delivering"
      ? "配達中"
      : queue?.deliveryState === "redelivering"
        ? "再配達中"
        : null;
  const hasStatus = sending || pendingLabel || deliveryLabel || receiptAt;
  return (
    <div
      className={`msg msg-${side}${tone ? " msg-" + tone : ""}${undelivered ? " is-undelivered" : ""}`}
    >
      <div className="msg-meta">
        {mentions?.length ? <MentionedThreads mentions={mentions} /> : null}
        <span className="msg-who">{who}</span>
      </div>
      <div className="msg-content">
        <div className="msg-body">
          {text && <SanitizedContent className="msg-bubble" text={text} linkId={linkId} />}
          {!!attachments?.length && <MessageAttachments files={attachments} />}
        </div>
        {(postedAt || hasStatus || onReply || permalink) && (
          <div className="msg-meta msg-footer">
            <Time at={postedAt} />
            {permalink}
            {postedAt && hasStatus && <span aria-hidden="true">·</span>}
            {sending && (
              <span className="msg-flag msg-flag-sending" role="status">
                <Loader2 className="size-3 animate-spin" aria-hidden="true" /> 送信中
              </span>
            )}
            {pendingLabel && (
              <span className="msg-flag msg-flag-pending" role="note" title={pendingLabel}>
                {pendingLabel}
              </span>
            )}
            {deliveryLabel && <span className="delivery-receipt">{deliveryLabel}</span>}
            {receiptAt && (
              <span className="delivery-receipt">
                <Check className="size-3" aria-hidden="true" /> 配達済み <Time at={receiptAt} />
              </span>
            )}
            {onReply && (
              <button type="button" className="reply-action" onClick={onReply}>
                <CornerUpLeft className="size-3" aria-hidden="true" />
                返信
              </button>
            )}
          </div>
        )}
      </div>
      {children}
    </div>
  );
}

// One folded line, like the hub's notices; the summary opens the whole note. The link to the post
// sits in the line too, so it must not toggle the note when it copies the address.
function HandoffNote({
  item,
  main,
  permalink,
}: {
  item: Extract<ConversationItem, { kind: "handoff" | "aside" }>;
  main: boolean;
  permalink?: ReactNode;
}) {
  const linkId = useIdLinks(main);
  return (
    <details className="handoff-note">
      <summary className="sys-divider">
        <span className="sys-body">
          <ChevronRight className="handoff-chevron size-3" aria-hidden="true" />
          <span className="sys-text" title={item.summary}>
            {item.summary}
          </span>
          <RowStamp
            at={item.at}
            permalink={permalink && <span onClick={(e) => e.preventDefault()}>{permalink}</span>}
          />
        </span>
      </summary>
      {item.text && <SanitizedContent className="handoff-text" text={item.text} linkId={linkId} />}
    </details>
  );
}

// Inside an open run, words that were no reply are one of its lines: the run already folds them,
// so they show whole under a quiet label instead of folding a second time.
function RunAside({
  item,
  main,
  permalink,
}: {
  item: Extract<ConversationItem, { kind: "aside" }>;
  main: boolean;
  permalink?: ReactNode;
}) {
  const linkId = useIdLinks(main);
  return (
    <div className="run-aside">
      <div className="sys-divider run-aside-head">
        <span className="sys-body">
          <span className="sys-text">{item.summary}</span>
          <RowStamp at={item.at} permalink={permalink} />
        </span>
      </div>
      <SanitizedContent className="run-aside-text" text={item.text} linkId={linkId} />
    </div>
  );
}

function Row({
  diagnostic,
  item,
  main,
  controls,
  onReply,
  permalink,
  inRun = false,
}: {
  diagnostic: DeliveryDiagnostic;
  controls?: ReactNode;
  item: ConversationItem;
  main: boolean;
  onReply?: (() => void) | undefined;
  permalink?: ReactNode;
  inRun?: boolean;
}) {
  switch (item.kind) {
    case "message":
      return (
        <MessageBubble
          item={item}
          main={main}
          permalink={permalink}
          onReply={onReply}
          reason={shortReason(diagnostic.block)}
          deliveredAt={
            item.side === "right" && !item.tone ? diagnostic.deliveredAt[item.seq] : undefined
          }
        >
          {controls}
        </MessageBubble>
      );
    case "answer":
      return (
        <div className="msg msg-right msg-answer">
          <div className="msg-meta">
            <span className="msg-who">あなた</span>
            <Time at={item.at} />
          </div>
          <div className="msg-bubble">
            <div className="answer-q">{item.question}</div>
            <div className="answer-a">{item.text}</div>
          </div>
          {main && <AnswerStatus item={item} />}
        </div>
      );
    case "card":
      return <Question item={item} main={main} />;
    case "delivery":
      return <DeliveryApproval owner={item.owner} />;
    case "brief":
      return (
        <details className="brief">
          <summary>
            <FileText className="size-3.5 inline mr-1 align-text-bottom" aria-hidden="true" />
            <span>依頼文の冒頭を見る</span>
          </summary>
          <div className="brief-text">{item.text}</div>
        </details>
      );
    case "aside":
      if (inRun) return <RunAside item={item} main={main} permalink={permalink} />;
      return <HandoffNote item={item} main={main} permalink={permalink} />;
    case "handoff":
      return <HandoffNote item={item} main={main} permalink={permalink} />;
    case "log":
      return (
        <div className="log-line">
          <span className="log-time">{chatTime(item.at)}</span>
          <span className="log-kind">{item.eventKind}</span>
          <span className="log-text">{item.text}</span>
          {!!item.attachments?.length && <MessageAttachments files={item.attachments} />}
        </div>
      );
    case "divider":
      if (
        main &&
        item.action?.kind === "thread" &&
        item.text.startsWith(THREAD_CREATED_PREFIX) &&
        !item.tone
      )
        return <ThreadCreated item={item} action={item.action} />;
      if (main && item.action?.kind === "thread-request")
        return <ThreadRequested action={item.action} at={item.at} />;
      return (
        <div role="separator" className={`sys-divider${item.tone ? " sys-" + item.tone : ""}`}>
          <div
            className={
              item.action?.kind !== "thread"
                ? "sys-body"
                : item.action.wrap
                  ? "sys-body sys-thread-wrap"
                  : "sys-body sys-thread-row"
            }
          >
            <span className="sys-main">
              <DividerText text={item.text} action={item.action} />
              {item.action?.kind === "file" && <OpenShelfFile path={item.action.path} />}
              {item.action?.kind === "diff" && (
                <SectionButton variant="secondary" size="xs" section="diff">
                  <FileDiff className="size-3" aria-hidden="true" />
                  <span>変更差分を見る</span>
                </SectionButton>
              )}
            </span>
            <RowStamp at={item.at} permalink={permalink} />
          </div>
        </div>
      );
  }
}

const rowKey = (item: ConversationItem) => `${item.seq}-${item.kind}`;

// One line for neighbouring status lines. Open, it stays as their heading and the lines follow it.
function StatusRun({
  run,
  open,
  toggle,
}: {
  run: ConversationItem[];
  open: boolean;
  toggle: () => void;
}) {
  // Both states share the first names, so a reader's place survives folding and older history.
  const names = run.map((item) => `run-${item.seq}`);
  const rows = open ? names : [...names, ...run.map(rowKey)];
  return (
    <div className="status-run" data-row={rows.join(" ")}>
      <button type="button" className="status-run-toggle" aria-expanded={open} onClick={toggle}>
        <ChevronRight className="status-run-chevron size-3" aria-hidden="true" />
        <span className="status-run-title">経過 {run.length} 件</span>
        <span className="status-run-counts">
          {runCounts(run).map(({ key, label, count }) => (
            <span key={key} className="status-run-count" data-status={key}>
              {label} {count}
            </span>
          ))}
        </span>
        <RowStamp at={run.findLast((item) => item.at)?.at ?? null} />
      </button>
    </div>
  );
}

// How long a run takes to open or close (style.css .status-run-body).
const RUN_MOTION_MS = 180;
const reducedMotion = () =>
  typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

// A run's heading and, while open, its lines on a rail beneath it. Closing, the lines stay until
// they have folded away, so a reader sees where they went.
function StatusRunBlock({
  run,
  open,
  toggle,
  children,
}: {
  run: ConversationItem[];
  open: boolean;
  toggle: () => void;
  children: ReactNode;
}) {
  const [closing, setClosing] = useState(false);
  const [was, setWas] = useState(open);
  if (was !== open) {
    setWas(open);
    setClosing(!open && !reducedMotion());
  }
  useEffect(() => {
    if (!closing) return;
    const timer = setTimeout(() => setClosing(false), RUN_MOTION_MS);
    return () => clearTimeout(timer);
  }, [closing]);
  return (
    <div className="status-run-block" data-open={open}>
      <StatusRun run={run} open={open} toggle={toggle} />
      {(open || closing) && (
        <div className="status-run-body" data-closing={closing || undefined} inert={closing}>
          <div className="status-run-clip">
            <div className="status-run-rows">{children}</div>
          </div>
        </div>
      )}
    </div>
  );
}

const excerpt = (item: ConversationItem) =>
  item.kind === "card"
    ? item.card.question
    : item.kind === "delivery"
      ? `${item.owner.title || item.owner.thread} の納品`
      : item.text;

export function Chat({
  diagnostic,
  data,
  conversation,
  thread,
  main = false,
  writable = true,
  scrollPosition,
}: {
  diagnostic: DeliveryDiagnostic;
  conversation: Conversation;
  data: ThreadResponse;
  thread?: string;
  main?: boolean;
  writable?: boolean;
  scrollPosition?: ReturnType<typeof readingPosition>;
}) {
  const {
    archived,
    detailShown,
    mainDetailShown,
    project,
    positions,
    diagnostics,
    setTab,
    setSection,
    thread: selected,
  } = useWorkspace();
  const cache = useQueryClient();
  const id = thread ?? "coord";
  const detail = main ? mainDetailShown : detailShown;
  const position = scrollPosition ?? readingPosition(positions, id);
  const recent = Math.max(data.olderBefore ?? 0, conversation.items.at(-historyPageSize)?.seq ?? 0);
  const [expanded, setFirst] = useState<number | undefined>(() =>
    position.current ? undefined : position.firstSeq,
  );
  const first = expanded ?? (position.current ? recent : (position.firstSeq ?? recent));
  const [loading, setLoading] = useState(false);
  // The lines whose run is open. A run that grows, or joins older lines, stays as it was.
  const [unfolded, setUnfolded] = useState<ReadonlySet<number>>(() => new Set());
  const say = useStatus();
  useLayoutEffect(() => {
    position.firstSeq = first;
    position.reveal = (seq) =>
      flushSync(() => {
        setFirst((current) => Math.min(current ?? first, seq));
        // A link can point at a line inside a folded run.
        setUnfolded((current) => new Set(current).add(seq));
      });
    return () => {
      delete position.reveal;
    };
  }, [position, first]);
  const start = conversation.items.findIndex((item) => item.seq >= first);
  const visible = start < 0 ? [] : conversation.items.slice(start);
  const earlier = start < 0 ? conversation.items.length : start;
  const hasOlder = earlier > 0 || !!data.olderBefore;
  // Status lines fold to one, so a page of them shows as little as an empty one.
  const readable = visible.some((item) => item.kind !== "divider" && item.kind !== "aside");
  // A burst of internal events or status lines can fill the newest page. Read backwards until
  // a message is available instead of showing a chat without one.
  useEffect(() => {
    if (readable) return;
    if (!data.olderBefore) {
      if (earlier) setFirst(0);
      return;
    }
    let active = true;
    void loadOlder(cache, project, id, detail)
      .then(() => {
        if (active)
          setFirst(cache.getQueryData(threadQuery(project, id, detail).queryKey)?.olderBefore ?? 0);
      })
      .catch((error) => {
        if (active) say("過去ログを読み込めませんでした　" + errorText(error), "error");
      });
    return () => {
      active = false;
    };
  }, [cache, project, id, detail, readable, earlier, data.olderBefore, say]);
  async function older(control: HTMLButtonElement) {
    const scroll = control.closest<HTMLElement>(".chat-scroll");
    if (scroll) {
      position.current = false;
      rememberRow(scroll, position);
    }
    setLoading(true);
    try {
      const previous = conversation.items[Math.max(0, earlier - historyPageSize)]?.seq ?? 0;
      if (data.olderBefore && (!earlier || previous < data.olderBefore)) {
        await loadOlder(cache, project, id, detail);
        const cursor = cache.getQueryData(threadQuery(project, id, detail).queryKey)?.olderBefore;
        setFirst(Math.max(previous < first ? previous : 0, cursor ?? 0));
      } else setFirst(previous);
    } catch (error) {
      say("過去ログを読み込めませんでした　" + errorText(error), "error");
    } finally {
      setLoading(false);
    }
  }
  const bySeq = useMemo(
    () => new Map(conversation.items.map((item) => [item.seq, item])),
    [conversation.items],
  );
  // Brings a post of either conversation into view and lights it up, reading older pages first
  // when it is not loaded yet.
  async function reveal(owner: string, seq: number, older: boolean, what: string) {
    const ownerDetail = owner === "coord" ? mainDetailShown : detailShown;
    const key = threadQuery(project, owner, ownerDetail).queryKey;
    try {
      let before = older ? cache.getQueryData(key)?.olderBefore : null;
      while (before && seq < before) {
        await loadOlder(cache, project, owner, ownerDetail);
        const next = cache.getQueryData(key)?.olderBefore;
        if (next === before) break;
        before = next;
      }
    } catch (error) {
      say(`${what}を読み込めませんでした　` + errorText(error), "error");
      return;
    }
    const pane = owner === "coord" ? "coord" : "thread";
    flushSync(() => {
      setTab(pane);
      if (pane === "thread") setSection("chat");
    });
    positions.get(owner)?.reveal?.(seq);
    const row = document.querySelector<HTMLElement>(
      `.${pane === "coord" ? "pane-main" : "pane-sub"} [data-seq="${seq}"]`,
    );
    if (!row) {
      say(`${what} #${seq} はこの会話に見つかりませんでした`, "error");
      return;
    }
    // A folded handoff note is what the link points at, so it arrives open.
    const note = row.querySelector<HTMLDetailsElement>("details.handoff-note");
    if (note) note.open = true;
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: "center" });
    // Stop following the newest post and keep this row in place. The scroll frame ignores its
    // own scroll events while it restores a pane that was just shown, and would otherwise
    // bring the conversation back to the end on the next frame.
    const frame = row.closest<HTMLElement>(".chat-scroll");
    if (frame) {
      const reading = readingPosition(positions, owner);
      reading.current = false;
      rememberRow(frame, reading);
    }
    row.classList.add("quote-highlight");
    setTimeout(() => row.classList.remove("quote-highlight"), 1600);
  }
  // A permanent address (?seq=) opens its post once, in the conversation it names.
  const search = useSearch({ strict: false }) as Record<string, unknown>;
  const linked = postSeq(search);
  const addressed = main ? !selected : selected === id;
  // An upgrade keeps the URL, but the reader may have scrolled away from its linked post.
  const arrived = useRef(position.restored && addressed && linked ? `${id}:${linked}` : null);
  useEffect(() => {
    delete position.restored;
    if (!linked || !addressed || arrived.current === `${id}:${linked}`) return;
    arrived.current = `${id}:${linked}`;
    void reveal(id, linked, true, "投稿");
  });
  // Posts and the hub's notices; cards carry their c- number instead.
  const permalinkOf = (item: ConversationItem) =>
    (item.kind === "message" || item.kind === "divider" || item.kind === "handoff") &&
    Number.isSafeInteger(item.seq) ? (
      <PostLink owner={id} seq={item.seq} />
    ) : undefined;
  const quote = (seq: number, side: "left" | "right") => {
    const target = bySeq.get(seq);
    const other = main ? selected : "coord";
    const source =
      other &&
      cache
        .getQueryData(threadQuery(project, other, main ? detailShown : mainDetailShown).queryKey)
        ?.events.find((event) => event.seq === seq);
    const reference = data.replySources?.[seq];
    const owner = target ? id : (reference?.thread ?? (source ? other : undefined));
    const label = target
      ? excerpt(target)
      : source
        ? String(source.text ?? source.question ?? "")
        : (reference?.label ?? "");
    return owner && (owner === id || owner === other) ? (
      <button
        type="button"
        className={side === "right" ? "quote-link quote-right" : "quote-link quote-left"}
        onClick={() => void reveal(owner, seq, !target, "返信元")}
      >
        <CornerDownRight className="size-3 shrink-0 text-[var(--accent-fg)]" aria-hidden="true" />
        <span className="font-semibold text-[var(--accent-fg)] shrink-0">返信元 #{seq}</span>
        {label && (
          <span className="truncate text-[var(--muted)]">
            {"　" + clip(label.replace(/\s+/g, " "), 72)}
          </span>
        )}
      </button>
    ) : (
      <span className={side === "right" ? "quote-link quote-right" : "quote-link quote-left"}>
        返信元 #{seq}
      </span>
    );
  };
  const reply = useReply(thread);
  const queue = useQueueControl(thread, data);
  const outgoing = useOutgoingMessages(thread, data);
  const canReply = writable && !archived;
  const toggleRun = (run: ConversationItem[], open: boolean) =>
    setUnfolded((current) => {
      const next = new Set(current);
      for (const { seq } of run) {
        if (open) next.add(seq);
        else next.delete(seq);
      }
      return next;
    });
  // The detail log shows every line in its place.
  const blocks = detail ? visible.map((item) => [item]) : statusRuns(visible);

  return (
    <div
      className="chat"
      data-human={!!needsAction(diagnostic.block, diagnostics)}
      aria-live={main ? "off" : undefined}
    >
      {hasOlder && (
        <div className="history-control">
          <button
            type="button"
            className="btn-sm btn-secondary"
            disabled={loading}
            onClick={(e) => older(e.currentTarget)}
          >
            {loading ? "読み込み中…" : "古いログを読み込む"}
          </button>
        </div>
      )}
      {blocks.map((run) => {
        const row = (item: ConversationItem, inRun = false) => (
          <div key={rowKey(item)} data-seq={item.seq} data-row={rowKey(item)} tabIndex={-1}>
            {item.kind === "message" && item.replyTo && quote(item.replyTo, item.side)}
            <Row
              diagnostic={diagnostic}
              item={item}
              main={main}
              inRun={inRun}
              permalink={permalinkOf(item)}
              controls={
                item.kind === "message" &&
                canReply &&
                (item.queue?.canPromote || item.queue?.canWithdraw) && (
                  <div className="queue-actions" role="group" aria-label="届け待ちの投稿">
                    {item.queue.canPromote && (
                      <Button
                        size="xs"
                        disabled={queue.busy}
                        pending={
                          queue.pending?.seq === item.seq && queue.pending.action === "promote"
                            ? "変更中…"
                            : undefined
                        }
                        onClick={() => queue.change(item.seq, "promote")}
                      >
                        割り込みに変更
                      </Button>
                    )}
                    {item.queue.canWithdraw && (
                      <Button
                        size="xs"
                        disabled={queue.busy}
                        pending={
                          queue.pending?.seq === item.seq && queue.pending.action === "withdraw"
                            ? "取り戻し中…"
                            : undefined
                        }
                        onClick={() => queue.change(item.seq, "withdraw")}
                      >
                        編集欄に戻す
                      </Button>
                    )}
                  </div>
                )
              }
              onReply={
                item.kind === "message" && item.replyable && canReply
                  ? () => reply(item.seq, item.text)
                  : undefined
              }
            />
          </div>
        );
        if (run.length === 1) return row(run[0]!);
        const open = run.some((item) => unfolded.has(item.seq));
        return (
          <StatusRunBlock
            key={`run-${run[0]!.seq}`}
            run={run}
            open={open}
            toggle={() => toggleRun(run, !open)}
          >
            {run.map((item) => row(item, true))}
          </StatusRunBlock>
        );
      })}
      {outgoing.map((item) => (
        <MessageBubble
          key={`sending-${item.attempt}`}
          item={item}
          reason={shortReason(diagnostic.block)}
          sending={!("seq" in item)}
          recorded={"seq" in item}
        />
      ))}
      {!hasOlder &&
        !conversation.items.length &&
        !outgoing.length &&
        (main ? (
          <div className="empty-state">
            <p className="guide-title">調整役に頼みたいことを書く</p>
          </div>
        ) : (
          <p className="muted small">まだ会話はありません。</p>
        ))}
    </div>
  );
}
