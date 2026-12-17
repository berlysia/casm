import { deliveryText } from "./model/delivery.ts";
import {
  Maximize2,
  Minimize2,
  FileDiff,
  FolderOpen,
  GitMerge,
  MessagesSquare,
  X,
  type LucideIcon,
} from "lucide-react";
import { Button, Icon, IdText, PendingContent } from "./ui/index.tsx";
import { Composer } from "./Composer.tsx";
import { Suspense, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import type { ThreadResponse } from "../types.ts";
import { Chat, DetailToggle } from "./Chat.tsx";
import { ChatScroll, readingPosition } from "./ChatScroll.tsx";
import { WorkingSlot } from "./LiveOutput.tsx";
import { errorText, hubPolling, threadQuery } from "./data.ts";
import { canSendToThread, diagnosticFor } from "./model/diagnostics.ts";
import { diffFiles } from "./model/diff.ts";
import { projectHash } from "./model/routes.ts";
import { FAILED_CLOSE_LABEL } from "../../types.ts";
import { othersHoldDelivery, unchangedLabel, unchangedWait } from "../../thread-state.ts";
import { verdictLabel } from "./model/status.ts";
import { threadTimeline } from "./model/timeline.ts";
import { Shots, useThreadShelf } from "./ShelfSlides.tsx";
import { CloseSection, DiffSection, Verify } from "./Review.tsx";
import { AgentModel } from "./Models.tsx";
import { SectionButton, ThreadProcessingBadge, ThreadStateBadge } from "./ThreadOperation.tsx";
import {
  useFocusCoordinator,
  useThreadOperation,
  useWorkspace,
  type Section,
} from "./workspace-context.ts";

function ClearButton() {
  const { project, setTab } = useWorkspace();
  return (
    <Button
      variant="ghost"
      size="xs"
      aria-label="スレッドの選択を解除"
      title="選択を解除"
      onClick={() => {
        setTab("list");
        location.hash = projectHash(project);
      }}
    >
      <Icon glyph={X} />
      <span className="back-label">一覧に戻る</span>
    </Button>
  );
}
export function ThreadError({ error }: { error: unknown }) {
  const { thread } = useWorkspace();
  return (
    <>
      <div className="pane-head sub-head">
        <div className="pane-head-row">
          <h2 className="pane-title">{thread}</h2>
          <ClearButton />
        </div>
        {thread && <ThreadProcessingBadge id={thread} />}
      </div>
      {thread && <ProcessingGuide id={thread} />}
      <div className="sub-guide">
        <div className="notice notice-error small">
          <p className="guide-title">スレッドを読み込めませんでした</p>
          <p className="guide-body">{errorText(error)}</p>
        </div>
      </div>
    </>
  );
}

export function RetryThread({ id }: { id: string }) {
  const { project, hubDown, detailShown } = useWorkspace();
  const query = useQuery({
    ...threadQuery(project, id, detailShown),
    retryOnMount: false,
    ...hubPolling(hubDown),
  });
  return query.data ? (
    <ThreadContent id={id} data={query.data} />
  ) : (
    <ThreadError error={query.error} />
  );
}

function ProcessingGuide({ id }: { id: string }) {
  const { hubDown } = useWorkspace();
  const { label, delivery } = useThreadOperation(id);
  if (!label) return null;
  return (
    <div className="sub-guide">
      <div className="guide-box" role="status">
        <p className="guide-title">
          <PendingContent>{label}</PendingContent>
        </p>
        {delivery && (
          <p className="guide-body small">
            {hubDown ? "Hub 起動待ち" : deliveryText(delivery.label)}
            {delivery.reason && `（${delivery.reason}）`}
          </p>
        )}
      </div>
    </div>
  );
}

function guideButton(section: Section, label: string, primary = false) {
  return (
    <SectionButton size="sm" variant={primary ? "primary" : "secondary"} section={section}>
      {label}
    </SectionButton>
  );
}

function Guide({ data }: { data: ThreadResponse }) {
  const focusCoordinator = useFocusCoordinator();
  const { view } = data;
  let title = "待機中";
  let body: string | null = null;
  // Nothing waits on the person: the box takes the plain look of a passive wait.
  let quiet = false;
  let actions: ReactNode;
  switch (view.state) {
    case "review_ready":
      title = "変更差分を確かめて閉じる";
      if (view.branch && !view.delivery?.review) {
        title = "調整役の確認待ち";
        quiet = othersHoldDelivery(view.delivery);
        body =
          view.delivery?.reason ??
          "操作は不要です。調整役が最新コミットを確かめ、承認が要るときに知らせます。確認を待たずに承認するときは「採否・終了」から納品案を開けます。";
      }
      actions = (
        <>
          {data.diff && guideButton("diff", "変更差分を見る", true)}
          {guideButton("close", "スレッドを閉じる", !data.diff)}
        </>
      );
      break;
    case "failed":
      title = "失敗しました";
      body = view.reason;
      actions = (
        <>
          <button type="button" className="btn-sm" onClick={focusCoordinator}>
            調整役にやり直しを頼む
          </button>
          {guideButton("diff", "変更差分を見る")}
          {guideButton("close", "スレッドを閉じる")}
        </>
      );
      break;
    case "done": {
      if (view.handedTo) {
        title = "引き継ぎ済み";
        body = "引き継ぎ先　" + view.handedTo;
        break;
      }
      if (view.closedFailed) {
        title = FAILED_CLOSE_LABEL;
        body = view.delivery?.reason ?? null;
        break;
      }
      const verdict =
        data.closedVerdict ?? data.events.findLast((e) => e.kind === "thread.closed")?.verdict;
      title = verdict ? `「${verdictLabel(String(verdict))}」で閉じました` : "閉じました";
      break;
    }
    case "working":
      title = "作業中";
      break;
    case "waiting":
      title = "先行スレッドの完了待ち";
      body = view.after.join(", ");
      break;
    case "paused":
      title = "一時停止";
      body = view.reason;
      break;
  }
  return (
    <div className="sub-guide">
      <div
        className={quiet ? "guide-box" : `guide-box guide-${view.state}`}
        data-quiet={quiet || undefined}
      >
        <p className="guide-title">{title}</p>
        {body && (
          <p className="guide-body small">
            <IdText text={body} />
          </p>
        )}
        {view.state === "review_ready" && <Verify data={data} />}
        {actions && <div className="guide-actions">{actions}</div>}
      </div>
    </div>
  );
}

export function ThreadPane({ id }: { id: string }) {
  const { project, hubDown, detailShown } = useWorkspace();
  const { data } = useSuspenseQuery({
    ...threadQuery(project, id, detailShown),
    ...hubPolling(hubDown),
    // File edits during a long turn do not generate project events.
    refetchInterval: hubDown
      ? hubPolling(true).refetchInterval
      : (q) => (q.state.data?.view.state === "working" && q.state.data.diff ? 15000 : false),
  });
  return <ThreadContent id={id} data={data} />;
}

function SectionScroll({
  id,
  section,
  children,
}: {
  id: string;
  section: Section;
  children: ReactNode;
}) {
  const { positions } = useWorkspace();
  const position = readingPosition(positions, id + "/" + section);
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    const restore = () => {
      if (el.clientHeight) el.scrollTop = position.top;
    };
    restore();
    const observer = new ResizeObserver(restore);
    observer.observe(el);
    return () => observer.disconnect();
  }, [position]);
  return (
    <div
      ref={ref}
      className="pane-scroll chat-scroll"
      onScroll={({ currentTarget: el }) => {
        if (el.clientHeight) position.top = el.scrollTop;
      }}
    >
      {children}
    </div>
  );
}

function ThreadContent({ id, data }: { id: string; data: ThreadResponse }) {
  const {
    project,
    positions,
    inbox,
    diagnostics,
    diagnosticByThread,
    section: requested,
    detail,
    detailShown,
    setDetail,
    expanded,
    setExpanded,
    threadBack,
  } = useWorkspace();
  const { locked, label } = useThreadOperation(id);
  const { view, diff } = data;
  // The list and this pane must agree, so prefer the state derived for the whole workspace.
  const diagnostic =
    (diagnostics && diagnosticByThread.get(id)) ||
    diagnosticFor(project, inbox, view, diagnostics, data);
  // The banner above the composer explains these states and carries their only actions.
  const bannerOnly =
    !!diagnostic.display.passiveWait ||
    !!diagnostic.display.read ||
    ["awaiting_answer", "resume_pending", "no_question"].includes(diagnostic.display.state);
  const canSend = canSendToThread(view, diagnostic.block);
  const follow = readingPosition(positions, id);
  const section = requested === "close" && view.state === "done" ? "chat" : requested;
  const conversation = useMemo(
    () => (section === "chat" ? threadTimeline(data, detailShown) : null),
    [data, detailShown, section],
  );
  const shelf = useThreadShelf(data);
  const shelfCount = shelf.files.length;
  const sections: { id: Section; glyph: LucideIcon; label: string }[] = [
    { id: "chat", glyph: MessagesSquare, label: "会話" },
    {
      id: "diff",
      glyph: FileDiff,
      label: diff?.uncommitted
        ? `差分 · 未コミット ${diff.uncommitted}件`
        : diff
          ? `差分 ${diffFiles(diff.files).length}`
          : "差分",
    },
    ...(shelfCount || shelf.retired.length || section === "shelf"
      ? [{ id: "shelf" as const, glyph: FolderOpen, label: `ファイル ${shelfCount}` }]
      : []),
    { id: "close", glyph: GitMerge, label: view.state === "done" ? "結果" : "採否・終了" },
  ];
  return (
    <>
      <div className="pane-head sub-head">
        <div className="pane-head-row">
          <h2 className="pane-title" title={view.title || id}>
            {view.title || id}
          </h2>
          <Button
            variant="ghost"
            size="xs"
            className="expand-thread"
            aria-label={expanded ? "元の幅に戻す" : "スレッドを拡大"}
            title={expanded ? "元の幅に戻す" : "スレッドを拡大"}
            onClick={() => setExpanded(!expanded)}
          >
            <Icon glyph={expanded ? Minimize2 : Maximize2} />
          </Button>
          <ClearButton />
        </div>
        <div className="thread-meta">
          {label ? (
            <ThreadProcessingBadge id={id} />
          ) : (
            <ThreadStateBadge thread={view} display={diagnostic.display} />
          )}
          <details key={id}>
            <summary>詳細</summary>
            <div className="marks">
              <AgentModel
                agent={view.agent}
                model={view.model}
                effort={view.effort}
                ranModel={view.ranModel ?? null}
              />
              {[id, view.branch, view.turns > 0 && view.turns + " ターン"].map(
                (v, i) =>
                  v && (
                    <span
                      key={i}
                      className={v === id ? "badge badge-subtle id-text" : "badge badge-subtle"}
                    >
                      {v}
                    </span>
                  ),
              )}
            </div>
          </details>
        </div>
      </div>
      {/* The diff and close tabs carry their own merge and close actions. */}
      {view.unchanged && section === "chat" ? (
        <section
          aria-label="結果報告"
          className="max-h-[40dvh] shrink-0 overflow-y-auto border-b border-[var(--border)] bg-[var(--bg-subtle)] px-4 py-3 text-sm [overflow-wrap:anywhere]"
        >
          <h3 className="font-semibold">{unchangedLabel(view.unchanged)}</h3>
          {view.state !== "done" && <p className="muted small">{unchangedWait(view.unchanged)}</p>}
          {view.state !== "done" && view.deliveryHold && guideButton("close", "納品前確認の解除へ")}
          {view.unchanged.report && (
            <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5">
              <dt className="muted">何が分かったか</dt>
              <dd>{view.unchanged.report.finding}</dd>
              <dt className="muted">根拠</dt>
              <dd>{view.unchanged.report.evidence}</dd>
              <dt className="muted">未確認</dt>
              <dd>{view.unchanged.report.unchecked}</dd>
              <dt className="muted">次にすること</dt>
              <dd>{view.unchanged.report.next}</dd>
            </dl>
          )}
        </section>
      ) : label ? (
        <ProcessingGuide id={id} />
      ) : (
        section === "chat" &&
        !bannerOnly &&
        (["review_ready", "done"].includes(view.state) ||
          !diagnostic.block ||
          (view.state === "failed" && !canSend && diagnostic.block.kind !== "failed")) && (
          <Guide data={data} />
        )
      )}
      <div className="sub-toolbar">
        <div className="segmented" role="tablist" aria-label="スレッドの表示">
          {sections.map((s) => (
            <SectionButton
              key={s.id}
              role="tab"
              variant={null}
              size={null}
              section={s.id}
              aria-selected={section === s.id}
              className={section === s.id ? "seg-btn is-active" : "seg-btn"}
            >
              <Icon glyph={s.glyph} />
              {s.label}
            </SectionButton>
          ))}
        </div>
        {section === "chat" && <DetailToggle checked={detail} change={setDetail} />}
      </div>
      <Suspense fallback={<div className="pane-scroll chat-scroll muted small">読み込み中…</div>}>
        {conversation ? (
          <ChatScroll
            position={follow}
            lead={threadBack}
            footer={
              <WorkingSlot
                working={conversation.working}
                thread={id}
                turn={view.turns}
                progress={conversation.progress}
              />
            }
          >
            <Chat
              diagnostic={diagnostic}
              data={data}
              conversation={conversation}
              thread={id}
              writable={!locked && canSend}
            />
          </ChatScroll>
        ) : (
          <SectionScroll key={section} id={id} section={section}>
            {section === "diff" ? (
              <DiffSection data={data} />
            ) : section === "shelf" ? (
              <Shots data={data} />
            ) : (
              <CloseSection data={data} />
            )}
          </SectionScroll>
        )}
        {section === "chat" && (
          <Composer thread={id} view={view} diagnostic={diagnostic} follow={follow} />
        )}
      </Suspense>
    </>
  );
}
