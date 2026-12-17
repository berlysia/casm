import { ArrowUpRight, MessagesSquare, ListTree, MessageSquare } from "lucide-react";
import { AsyncButton, Button, Icon, Phrases } from "./ui/index.tsx";
import { diagnosticFor } from "./model/diagnostics.ts";
import { Composer, DraftProvider } from "./Composer.tsx";
import { flushSync } from "react-dom";
import { useDeferredValue, useLayoutEffect, useMemo, useRef, useState, useTransition } from "react";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Outlet, useNavigate } from "@tanstack/react-router";
import { Chat, DetailToggle } from "./Chat.tsx";
import { ThreadStateBadge } from "./ThreadOperation.tsx";
import {
  diagnosticsQuery,
  hubPolling,
  inboxQuery,
  projectKey,
  threadQuery,
  useProjectEvents,
} from "./data.ts";
import { clearReading, restoredReading, saveReading } from "./reload-reading.ts";
import { ChatScroll, readingPosition, rememberRow, type ReadingPosition } from "./ChatScroll.tsx";
import { decisionQuery, type PolicySettings } from "./decision-data.ts";
import {
  automaticDelivery,
  canQueueAutomaticDelivery,
  type HubDelivery,
} from "./model/delivery.ts";
import { awaitsPersonOn, displayRank, workerThreads } from "./model/status.ts";
import { coordinatorTimeline } from "./model/timeline.ts";
import { CoordinatorModel } from "./Models.tsx";
import { Shell } from "./Shell.tsx";
import { Library } from "./Library.tsx";
import { WorkingSlot } from "./LiveOutput.tsx";
import { PaneDivider } from "./PaneDivider.tsx";
import { usePostJump, type View } from "./PostJump.tsx";
import { ThreadList } from "./ThreadList.tsx";
import type { DecisionsResponse } from "../../types.ts";
import {
  WorkspaceContext,
  isThreadFinishing,
  type Pane,
  type Section,
  type ThreadAction,
} from "./workspace-context.ts";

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
  const [restored] = useState(() => restoredReading(project));
  const [mainDetail, setMainDetail] = useState(restored?.mainDetail ?? false);
  const mainDetailShown = useDeferredValue(mainDetail);
  const [detail, setDetail] = useState(restored?.detail ?? false);
  const detailShown = useDeferredValue(detail);
  const { data: coord } = useSuspenseQuery({
    ...threadQuery(project, "coord", mainDetailShown),
    ...hubPolling(hubDown),
  });
  const diagnosticQuery = useQuery(diagnosticsQuery(project, hubDown));
  const diagnostics = diagnosticQuery.data;
  const diagnostic = diagnosticFor(project, inbox, coord.view, diagnostics, coord);
  const diagnosticByThread = useMemo(
    () =>
      new Map(
        inbox.threads.map(
          (t) => [t.thread, diagnosticFor(project, inbox, t, diagnostics)] as const,
        ),
      ),
    [project, inbox, diagnostics],
  );
  const { connection, refreshError } = useProjectEvents(project, !!inbox.archived);
  const [expanded, setExpanded] = useState(false);
  const [threadCollapsed, setThreadCollapsed] = useState(false);
  const [tab, selectTab] = useState<Pane>(restored?.tab ?? (thread ? "thread" : "coord"));
  function setTab(next: Pane) {
    if (next === "thread") setThreadCollapsed(false);
    else setExpanded(false);
    selectTab(next);
  }
  const [section, setSection] = useState<Section>("chat");
  const [lastThread, setLastThread] = useState(thread);
  const [panePending, startPaneTransition] = useTransition();
  const [sectionPending, startThreadTransition] = useTransition();
  const [sectionSource, setSectionSource] = useState<string>();
  const pending = useRef<{ id: string | undefined; section: Section; tab?: Pane } | null>(null);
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
  const hasDeliveryCandidate = !inbox.archived && inbox.threads.some(canQueueAutomaticDelivery);
  const policy = useQuery({
    ...decisionQuery<PolicySettings>(project, "policy"),
    enabled: hasDeliveryCandidate,
  });
  const auto = policy.data?.delivery?.mode === "auto";
  const decisions = useQuery({
    ...decisionQuery<DecisionsResponse>(project, "decisions"),
    enabled: hasDeliveryCandidate && auto,
  });
  const checkingDelivery =
    hasDeliveryCandidate && (policy.isPending || (auto && decisions.isPending));
  const hubDeliveryByThread = useMemo(() => {
    const active = new Map<string, HubDelivery>();
    for (const view of inbox.threads) {
      const delivery =
        view.delivery?.owner === "hub"
          ? view.delivery
          : automaticDelivery(
              view,
              checkingDelivery,
              auto && !inbox.archived ? decisions.data : undefined,
              diagnostics?.threads[view.thread]?.verifyState,
            );
      if (delivery) active.set(view.thread, delivery);
    }
    // The inbox covers every thread and continues to refresh when a pane is closed.
    if (
      selectedView?.delivery?.owner === "hub" &&
      !inbox.threads.some((v) => v.thread === selectedView.thread)
    )
      active.set(selectedView.thread, selectedView.delivery);
    return active;
  }, [auto, checkingDelivery, decisions.data, diagnostics, inbox, selectedView]);
  async function runThreadAction(id: string, action: ThreadAction, run: () => Promise<void>) {
    if (
      inbox.archived ||
      (action !== "hold" && hubDeliveryByThread.has(id)) ||
      activeActions.current.has(id)
    )
      return;
    activeActions.current.set(id, action);
    const inFlight = new Map(activeActions.current);
    if (action === "preview" || action === "refresh-plan") {
      // Commit the disabled controls in every pane before starting the request.
      flushSync(() => setInFlightByThread(inFlight));
    } else {
      setInFlightByThread(inFlight);
    }
    try {
      await run();
    } finally {
      activeActions.current.delete(id);
      setInFlightByThread(new Map(activeActions.current));
    }
  }
  const [positions] = useState(() => new Map<string, ReadingPosition>(restored?.positions));
  const threadSwitching = requestedThread !== thread;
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
  // Puts back the pane, the thread and its section that a link moved the reader away from.
  const restoreView = async (view: View) => {
    flushSync(() => {
      setTab(view.tab);
      if (view.thread !== thread) return;
      setSection(view.section);
      setExpanded(view.expanded);
    });
    if (view.thread === thread && !threadSwitching) return;
    pending.current = { id: view.thread, section: view.section, tab: view.tab };
    await (view.thread === undefined
      ? navigate({ to: "/p/$project", params: { project } })
      : navigate({ to: "/p/$project/t/$thread", params: { project, thread: view.thread } }));
  };
  const postJump = usePostJump({
    project,
    positions,
    initialTrail: restored?.trail,
    view: { tab, section, expanded, ...(thread !== undefined && { thread }) },
    switching: threadSwitching,
    requestedThread,
    detailOf: (owner) => (owner === "coord" ? mainDetailShown : detailShown),
    setTab,
    setSection,
    openThread,
    restoreView,
  });
  // The way back stands in the pane the last link led to; a narrow screen shows only that one.
  const backInThread = tab === "thread" && thread !== undefined && !threadCollapsed;
  useLayoutEffect(() => {
    clearReading();
    const save = () =>
      saveReading({
        project,
        tab,
        mainDetail: mainDetailShown,
        detail: detailShown,
        trail: postJump.trail,
        positions: [...positions]
          .filter(([id]) => id === "coord" || id === thread)
          .map(([id, pos]) => [id, { ...pos, restored: true }]),
      });
    window.addEventListener("casm-save-reading", save);
    return () => window.removeEventListener("casm-save-reading", save);
  }, [project, thread, tab, mainDetailShown, detailShown, positions, postJump.trail]);
  const follow = readingPosition(positions, "coord");
  const mainPane = useRef<HTMLElement>(null);
  const mainPending = mainDetail !== mainDetailShown;
  const threadPending = threadSwitching || sectionPending || detail !== detailShown;
  if (thread !== lastThread) {
    setLastThread(thread);
    setSectionSource(undefined);
    setExpanded(false);
    const arriving = pending.current?.id === thread ? pending.current : null;
    setTab(arriving?.tab ?? (thread ? "thread" : tab === "thread" ? "list" : tab));
    setSection(arriving?.section ?? "chat");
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
    () => coordinatorTimeline(inbox, coord, mainDetailShown, diagnostics?.coordinator),
    [inbox, coord, mainDetailShown, diagnostics?.coordinator],
  );
  const displayOf = (t: { thread: string }) => diagnosticByThread.get(t.thread)!.display;
  const threads = useMemo(
    () =>
      workerThreads(inbox.threads, (t) =>
        displayRank(diagnosticByThread.get(t.thread)!.display.state),
      ),
    [inbox, diagnosticByThread],
  );
  const isFinishing = (id: string) =>
    hubDeliveryByThread.has(id) || isThreadFinishing(inFlightByThread.get(id));
  const attention = threads.filter(
    (t) => awaitsPersonOn(t, displayOf(t)) && !isFinishing(t.thread),
  );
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
      const question = node.querySelector(".card-question");
      const destination = question?.getClientRects().length ? question : node;
      destination.scrollIntoView({ block: "center" });
      const frame = node.closest<HTMLElement>(".chat-scroll");
      if (frame && frame.scrollHeight > frame.clientHeight) {
        const position = localCard && thread ? readingPosition(positions, thread) : follow;
        position.current = false;
        rememberRow(frame, position);
      }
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
      // Narrow tabs hide the prefix, so the width goes to the name that tells threads apart.
      prefix: title && "スレッド　",
      label: title || "スレッド",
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
          expanded,
          setExpanded,
          project,
          thread,
          positions,
          requestedThread,
          threadSwitching,
          hubDown,
          archived: !!inbox.archived,
          inbox,
          diagnostics,
          diagnosticByThread,
          jumpCard,
          postJump,
          threadBack: backInThread && postJump.backButton,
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
                  <span title={t.label}>
                    {"prefix" in t && t.prefix && (
                      <span className="max-[440px]:sr-only">{t.prefix}</span>
                    )}
                    {t.id === "thread" ? <Phrases text={t.label} /> : t.label}
                  </span>
                  {"count" in t && (
                    <span className="tab-badge" hidden={!t.count}>
                      {t.count}
                    </span>
                  )}
                </button>
              ))}
            </nav>
            <div
              className="ws-grid"
              data-expanded={!!thread && expanded}
              data-thread-collapsed={threadCollapsed}
            >
              <ThreadList threads={threads} />
              <PaneDivider side="list" />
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
                        <ThreadStateBadge thread={view} display={diagnostic.display} />
                      ) : (
                        <span className="badge state-idle">未起動</span>
                      )}
                      <CoordinatorModel
                        running={
                          view.casmId == null
                            ? null
                            : { agent: view.agent, model: view.model, effort: view.effort }
                        }
                        ranModel={view.ranModel ?? null}
                        configured={inbox.coordinator}
                      />
                    </div>
                  </div>
                  <DetailToggle checked={mainDetail} change={setMainDetail} />
                  <Button
                    size="sm"
                    className="toggle-thread-pane"
                    aria-controls="workspace-thread-pane"
                    aria-expanded={!threadCollapsed}
                    onClick={() => {
                      if (threadCollapsed) setTab("thread");
                      else setThreadCollapsed(true);
                    }}
                  >
                    {threadCollapsed ? "スレッドを開く" : "スレッドを折りたたむ"}
                  </Button>
                </div>
                <Composer
                  view={view}
                  diagnostic={diagnostic}
                  follow={follow}
                  jump={
                    waiting.length > 0 && (
                      <button
                        type="button"
                        className="attention-jump"
                        aria-label={
                          deliveryApprovals.length
                            ? conversation.waitingCards.length
                              ? `未回答の質問と納品の承認 ${waiting.length} 件へ移動`
                              : `納品の承認 ${waiting.length} 件へ移動`
                            : `未回答の質問 ${waiting.length} 件へ移動`
                        }
                        onClick={() => jumpCard(waiting[0]!)}
                      >
                        {[
                          conversation.waitingCards.length > 0 &&
                            `質問 ${conversation.waitingCards.length}`,
                          deliveryApprovals.length > 0 && `承認 ${deliveryApprovals.length}`,
                        ]
                          .filter(Boolean)
                          .join("・") + " へ移動"}
                        <Icon glyph={ArrowUpRight} />
                      </button>
                    )
                  }
                >
                  <ChatScroll
                    position={follow}
                    lead={!backInThread && postJump.backButton}
                    footer={
                      <WorkingSlot
                        working={conversation.working}
                        thread="coord"
                        turn={view.turns}
                        progress={conversation.progress}
                        main
                      />
                    }
                  >
                    <Chat data={coord} conversation={conversation} diagnostic={diagnostic} main />
                  </ChatScroll>
                </Composer>
              </section>
              <PaneDivider side="main" />
              <section
                id="workspace-thread-pane"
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
                                  openThread(
                                    t.thread,
                                    displayOf(t).state === "review_ready" && !t.unchanged
                                      ? "diff"
                                      : "chat",
                                  )
                                }
                              >
                                <ThreadStateBadge thread={t} />
                                <span className="quick-title-text">{t.title || t.thread}</span>
                                <span className="muted small id-text">{t.thread}</span>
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
