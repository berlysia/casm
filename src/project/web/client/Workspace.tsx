import { MessagesSquare, ListTree, MessageSquare } from "lucide-react";
import { AsyncButton, Icon } from "./ui/index.tsx";
import { diagnosticFor } from "./model/diagnostics.ts";
import { Composer, DraftProvider } from "./Composer.tsx";
import { flushSync } from "react-dom";
import { useDeferredValue, useLayoutEffect, useMemo, useRef, useState, useTransition } from "react";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Outlet, useNavigate } from "@tanstack/react-router";
import { Chat, DetailToggle, StateBadge } from "./Chat.tsx";
import {
  diagnosticsQuery,
  hubPolling,
  inboxQuery,
  projectKey,
  threadQuery,
  useProjectEvents,
} from "./data.ts";
import { ChatScroll, readingPosition, type ReadingPosition } from "./ChatScroll.tsx";
import { ATTENTION_STATES, workerThreads } from "./model/status.ts";
import { clip } from "./model/text.ts";
import { coordinatorTimeline } from "./model/timeline.ts";
import { CoordinatorModel } from "./Models.tsx";
import { Shell } from "./Shell.tsx";
import { Library } from "./Library.tsx";
import { ThreadList } from "./ThreadList.tsx";
import { ThreadProcessingBadge } from "./ThreadOperation.tsx";
import type { DeliveryStatus, ThreadView } from "../../types.ts";
import {
  WorkspaceContext,
  isThreadFinishing,
  useThreadOperation,
  useWorkspace,
  type Pane,
  type Section,
  type ThreadAction,
} from "./workspace-context.ts";

// Undelivered work stays one collapsed line above the conversation, so a long backlog of
// threads cannot push the coordinator's conversation out of the pane.
function DeliveryNotice({
  clone,
  threads,
  open,
}: {
  clone: string | undefined;
  threads: ThreadView[];
  open: (thread: string) => Promise<void>;
}) {
  const { hubDeliveryByThread } = useWorkspace();
  const pending = threads.filter((t) => t.delivery || hubDeliveryByThread.has(t.thread));
  if (!clone && pending.length === 0) return null;
  const byOwner = new Map<string, number>();
  for (const t of pending) {
    const owner = (hubDeliveryByThread.get(t.thread) ?? t.delivery)?.owner;
    if (owner) byOwner.set(owner, (byOwner.get(owner) ?? 0) + 1);
  }
  return (
    <details className="notice notice-warn delivery-notice">
      <summary>
        未納品 {pending.length + (clone ? 1 : 0)} 件
        <span className="muted small">
          {[...byOwner].map(([owner, n]) => `${owner} ${n}`).join("・")}
        </span>
      </summary>
      <ul className="delivery-list">
        {clone && <li className="delivery-item">{clone}</li>}
        {pending.map((t) => (
          <li key={t.thread} className="delivery-item">
            <AsyncButton
              variant={null}
              size={null}
              className="delivery-title"
              onClick={() => open(t.thread)}
            >
              {t.title || t.thread}
            </AsyncButton>
            <DeliveryLabel thread={t} />
          </li>
        ))}
      </ul>
    </details>
  );
}

function DeliveryLabel({ thread }: { thread: ThreadView }) {
  const { label, delivery } = useThreadOperation(thread.thread);
  const status = delivery ?? (!label ? thread.delivery : undefined);
  return (
    <>
      {label ? (
        <ThreadProcessingBadge id={thread.thread} />
      ) : (
        <span className="delivery-label">{thread.delivery?.label}</span>
      )}
      {status && (
        <span className="muted small">
          {delivery ? status.label : `${status.owner}が${status.next}`}
          {status.reason && `（${status.reason}）`}
        </span>
      )}
    </>
  );
}

export function Workspace({
  project,
  thread,
  requestedThread,
}: {
  project: string;
  thread: string | undefined;
  requestedThread: string | undefined;
}) {
  const navigate = useNavigate();
  const cache = useQueryClient();
  const { data: inbox } = useSuspenseQuery(inboxQuery(project));
  const hubDown = inbox.hub.running === false;
  const [mainDetail, setMainDetail] = useState(false);
  const mainDetailShown = useDeferredValue(mainDetail);
  const [detail, setDetail] = useState(false);
  const detailShown = useDeferredValue(detail);
  const { data: coord } = useSuspenseQuery({
    ...threadQuery(project, "coord", mainDetailShown),
    ...hubPolling(hubDown),
  });
  const diagnosticQuery = useQuery(diagnosticsQuery(project, hubDown));
  const diagnostics = diagnosticQuery.data;
  const diagnostic = diagnosticFor(project, inbox, coord.view, diagnostics, coord);
  const { connection, refreshError } = useProjectEvents(project, !!inbox.archived);
  const [tab, setTab] = useState<Pane>(thread ? "thread" : "coord");
  const [section, setSection] = useState<Section>("chat");
  const [lastThread, setLastThread] = useState(thread);
  const [panePending, startPaneTransition] = useTransition();
  const [sectionPending, startThreadTransition] = useTransition();
  const [sectionSource, setSectionSource] = useState<string>();
  const pending = useRef<{ id: string; section: Section } | null>(null);
  const passkey = useRef<AbortController | null>(null);
  const [signing, setSigning] = useState(false);
  const activeActions = useRef(new Map<string, ThreadAction>());
  const [inFlightByThread, setInFlightByThread] = useState<ReadonlyMap<string, ThreadAction>>(
    () => new Map(),
  );
  const { data: selectedView } = useQuery({
    ...threadQuery(project, thread ?? "", detailShown),
    enabled: false,
    select: (data) => data.view,
  });
  const hubDeliveryByThread = useMemo(() => {
    const active = new Map<string, DeliveryStatus>();
    for (const view of inbox.threads) {
      if (view.delivery?.owner === "hub") active.set(view.thread, view.delivery);
    }
    if (selectedView?.delivery?.owner === "hub")
      active.set(selectedView.thread, selectedView.delivery);
    return active;
  }, [inbox.threads, selectedView]);
  async function runThreadAction(id: string, action: ThreadAction, run: () => Promise<void>) {
    if (inbox.archived || hubDeliveryByThread.has(id) || activeActions.current.has(id)) return;
    activeActions.current.set(id, action);
    setInFlightByThread(new Map(activeActions.current));
    try {
      await run();
    } finally {
      activeActions.current.delete(id);
      setInFlightByThread(new Map(activeActions.current));
    }
  }
  const positions = useRef(new Map<string, ReadingPosition>()).current;
  const follow = readingPosition(positions, "coord");
  const mainPane = useRef<HTMLElement>(null);
  const mainPending = mainDetail !== mainDetailShown;
  const threadSwitching = requestedThread !== thread;
  const threadPending = threadSwitching || sectionPending || detail !== detailShown;
  if (thread !== lastThread) {
    setLastThread(thread);
    setSectionSource(undefined);
    setTab(thread ? "thread" : tab === "thread" ? "list" : tab);
    setSection(pending.current && pending.current.id === thread ? pending.current.section : "chat");
  }
  useLayoutEffect(() => {
    if (thread === requestedThread || pending.current?.id !== requestedThread)
      pending.current = null;
  }, [requestedThread, thread]);
  useLayoutEffect(() => {
    document.body.classList.add("workspace-mode");
    return () => {
      document.body.classList.remove("workspace-mode");
      passkey.current?.abort();
    };
  }, []);
  const conversation = useMemo(
    () => coordinatorTimeline(inbox, coord, mainDetailShown),
    [inbox, coord, mainDetailShown],
  );
  const threads = useMemo(() => workerThreads(inbox.threads), [inbox]);
  const isFinishing = (id: string) =>
    hubDeliveryByThread.has(id) || isThreadFinishing(inFlightByThread.get(id));
  const attention = threads.filter((t) => ATTENTION_STATES.has(t.state) && !isFinishing(t.thread));
  const deliveryApprovals = conversation.waitingDeliveries.filter((id) => !isFinishing(id));
  const waiting = [
    ...conversation.waitingCards.map((c) => c.card),
    ...deliveryApprovals.map((id) => `delivery:${id}`),
  ];
  const title = thread && (inbox.threads.find((t) => t.thread === thread)?.title || thread);
  const changeSection = (next: Section, source: string) => {
    setSectionSource(source);
    startThreadTransition(() => setSection(next));
  };
  const openThread = async (id: string, next?: Section) => {
    startPaneTransition(() => setTab("thread"));
    if (id === thread && !threadSwitching) {
      if (next) startThreadTransition(() => setSection(next));
      document.querySelector(".pane-sub .chat-scroll")?.scrollIntoView({ block: "nearest" });
    } else {
      pending.current = { id, section: next ?? "chat" };
      await navigate({ to: "/p/$project/t/$thread", params: { project, thread: id } });
    }
  };
  const jumpCard = (id: string, inThread = false) => {
    const selector = `[data-card="${CSS.escape(id)}"]`;
    const localCard = inThread && document.querySelector(".pane-sub " + selector);
    flushSync(() => setTab(localCard ? "thread" : "coord"));
    const target = conversation.items.find(
      (item) =>
        (item.kind === "card" && item.card.card === id) ||
        (item.kind === "delivery" && "delivery:" + item.owner.thread === id),
    );
    if (!localCard && target) follow.reveal?.(target.seq);
    const node = localCard || mainPane.current?.querySelector(selector);
    if (node) {
      node.querySelector<HTMLElement>("button.option-btn")?.focus({ preventScroll: true });
      node.scrollIntoView({ block: "center" });
      node.classList.add("is-flash");
      window.setTimeout(() => node.classList.remove("is-flash"), 1600);
    }
  };
  const tabs = [
    { id: "coord", glyph: MessagesSquare, label: "調整役", count: waiting.length },
    { id: "list", glyph: ListTree, label: "スレッド一覧", count: attention.length },
    {
      id: "thread",
      glyph: MessageSquare,
      label: title ? "スレッド　" + clip(title, 14) : "スレッド",
    },
  ] as const;
  const view = coord.view;
  return (
    <Shell
      project={project}
      thread={title}
      connection={connection}
      refreshError={refreshError ?? diagnosticQuery.error}
      refresh={() =>
        cache.invalidateQueries({ queryKey: projectKey(project) }, { throwOnError: true })
      }
    >
      <WorkspaceContext.Provider
        value={{
          project,
          thread,
          positions,
          requestedThread,
          threadSwitching,
          hubDown,
          archived: !!inbox.archived,
          inbox,
          diagnostics,
          jumpCard,
          openThread,
          setTab,
          section,
          setSection,
          detail,
          detailShown,
          mainDetailShown,
          setDetail,
          changeSection,
          pendingSectionSource: sectionPending ? sectionSource : undefined,
          inFlightByThread,
          hubDeliveryByThread,
          runThreadAction,
          passkey,
          signing,
          setSigning,
        }}
      >
        <DraftProvider>
          <div
            className={`workspace tab-${tab}`}
            data-signing={signing}
            data-pending={inFlightByThread.size > 0}
          >
            <nav
              className={panePending ? "ws-tabs is-pending" : "ws-tabs"}
              role="tablist"
              aria-label="表示する欄"
              aria-busy={panePending || undefined}
            >
              {tabs.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  className={`ws-tab ws-tab-${t.id}${tab === t.id ? " is-active" : ""}`}
                  aria-selected={tab === t.id}
                  onClick={() => startPaneTransition(() => setTab(t.id))}
                >
                  <Icon glyph={t.glyph} />
                  <span>{t.label}</span>
                  {"count" in t && (
                    <span className="tab-badge" hidden={!t.count}>
                      {t.count}
                    </span>
                  )}
                </button>
              ))}
            </nav>
            <div className="ws-grid">
              <ThreadList threads={threads} />
              <section
                ref={mainPane}
                className={mainPending ? "pane pane-main is-pending" : "pane pane-main"}
                aria-label="調整役との会話"
                aria-busy={mainPending || undefined}
              >
                <div className="pane-head">
                  <div className="pane-head-row">
                    <h2 className="pane-title">
                      <Icon glyph={MessagesSquare} />
                      調整役
                    </h2>
                    <div className="marks">
                      {view.casmId != null ? (
                        <StateBadge state={view.state} />
                      ) : (
                        <span className="badge state-idle">未起動</span>
                      )}
                      <CoordinatorModel
                        running={
                          view.casmId == null
                            ? null
                            : { agent: view.agent, model: view.model, effort: view.effort }
                        }
                        configured={inbox.coordinator}
                      />
                      {view.tainted && <span className="badge badge-tainted">外を読んだ</span>}
                    </div>
                  </div>
                  <DetailToggle checked={mainDetail} change={setMainDetail} />
                </div>
                <div className="pane-notice">
                  <DeliveryNotice
                    clone={inbox.threads.find((v) => v.role === "coordinator")?.cloneOutstanding}
                    threads={threads}
                    open={openThread}
                  />
                </div>
                <div className="attention-banner" hidden={!waiting.length}>
                  {waiting.length > 0 && (
                    <button
                      type="button"
                      className="btn-sm btn-primary"
                      onClick={() => jumpCard(waiting[0]!)}
                    >
                      {deliveryApprovals.length
                        ? conversation.waitingCards.length
                          ? `未回答の質問と納品の承認 ${waiting.length} 件へ移動`
                          : `納品の承認 ${waiting.length} 件へ移動`
                        : `未回答の質問 ${waiting.length} 件へ移動`}
                    </button>
                  )}
                </div>
                <ChatScroll position={follow}>
                  <Chat
                    data={coord}
                    conversation={conversation}
                    turn={view.turns}
                    diagnostic={diagnostic}
                    main
                  />
                </ChatScroll>
                <Composer view={view} diagnostic={diagnostic} follow={follow} />
              </section>
              <section
                className={threadPending ? "pane pane-sub is-pending" : "pane pane-sub"}
                aria-label="スレッドの会話"
                aria-busy={threadPending || undefined}
              >
                {thread ? (
                  <Outlet />
                ) : (
                  <>
                    <div className="pane-head sub-head">
                      <div className="pane-head-row">
                        <h2 className="pane-title">スレッド</h2>
                      </div>
                    </div>
                    <div className="sub-guide">
                      <div className="guide-box">
                        <p className="guide-title">スレッドを選ぶ</p>
                      </div>
                    </div>
                    <div className="sub-toolbar">
                      <div className="segmented" role="tablist" aria-label="スレッドの表示" />
                    </div>
                    <div className="pane-scroll chat-scroll">
                      {attention.length > 0 && (
                        <>
                          <h3 className="quick-title">あなたの確認待ち</h3>
                          <div className="quick-list">
                            {attention.map((t) => (
                              <AsyncButton
                                variant={null}
                                size={null}
                                className="quick-btn"
                                key={t.thread}
                                onClick={() =>
                                  openThread(t.thread, t.state === "review_ready" ? "diff" : "chat")
                                }
                              >
                                <StateBadge state={t.state} />
                                <span className="quick-title-text">{t.title || t.thread}</span>
                                <span className="muted small">{t.thread}</span>
                              </AsyncButton>
                            ))}
                          </div>
                        </>
                      )}
                    </div>
                  </>
                )}
              </section>
            </div>
          </div>
          <Library />
        </DraftProvider>
      </WorkspaceContext.Provider>
    </Shell>
  );
}
