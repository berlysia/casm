import {
  holdSource,
  othersHoldDelivery,
  unchangedLabel,
  unchangedWait,
} from "../../thread-state.ts";
import { Fragment, useState } from "react";
import { needsAction, shortReason } from "./model/diagnostics.ts";
import { pendingAnswerNotice, pendingPreview } from "../../message-source.ts";
import { BookOpen, FolderOpen, ListTree } from "lucide-react";
import { AsyncButton, Badge, IdText, Phrases, StateBadge } from "./ui/index.tsx";
import type { ThreadView } from "../../types.ts";
import { AgentModel } from "./Models.tsx";
import { useLibrary, useLibraryCounts } from "./Library.tsx";
import { openCardsOf } from "./model/cards.ts";
import { autoWaitOf, deliveryText } from "./model/delivery.ts";
import { threadHash } from "./model/routes.ts";
import { awaitsPersonOn, displayLabel, DISPLAY_LABELS } from "./model/status.ts";
import { clip } from "./model/text.ts";
import { AutoWaitText, ThreadProcessingBadge } from "./ThreadOperation.tsx";
import { isThreadFinishing, useThreadOperation, useWorkspace } from "./workspace-context.ts";

function LibraryEntry() {
  const { memory, shelf } = useLibraryCounts();
  const { open } = useLibrary();
  return (
    <div className="list-extras">
      <h3 className="list-extras-title">記憶とファイル</h3>
      <div className="library-entry">
        <AsyncButton variant="secondary" size="sm" onClick={() => open("memory")}>
          <BookOpen className="size-3.5" aria-hidden="true" />
          <span>記憶管理</span>
          {memory.data && <span className="muted">{memory.data.topics.length}</span>}
        </AsyncButton>
        <AsyncButton variant="secondary" size="sm" onClick={() => open("shelf")}>
          <FolderOpen className="size-3.5" aria-hidden="true" />
          <span>ファイル一覧</span>
          {shelf.data && <span className="muted">{shelf.data.files.length}</span>}
        </AsyncButton>
      </div>
    </div>
  );
}

function ThreadRow({ t }: { t: ThreadView }) {
  const { project, diagnostics, diagnosticByThread, requestedThread, openThread } = useWorkspace();
  const { label, action } = useThreadOperation(t.thread);
  // The hub takes it in alone: the same grey wait as the conversation, even while the hub holds
  // it in its queue. Only the hub's own run and the person's own action show as processing.
  const auto = autoWaitOf(t, action);
  const cards = openCardsOf(t).length;
  const { block, display, verifyState, undelivered } = diagnosticByThread.get(t.thread)!;
  // A title wraps between its phrases and its state stays whole, so a narrow row never shows
  // 「（作」 at the end of one line and 「業中）」 at the start of the next.
  const waits = block?.kind === "waiting_after" && (
    <>
      {block.worktreeBlocked
        ? block.summary + "。" + block.resolution + "　"
        : "先行スレッド待ち　"}
      {block.dependencies.map((d, i) => {
        const state = diagnosticByThread.get(d.thread)?.display.state ?? d.state;
        return (
          <Fragment key={d.thread}>
            {i > 0 && "、"}
            {d.title ? <Phrases text={d.title} /> : <IdText text={d.thread} />}
            <wbr />
            <span className="whitespace-nowrap">{`（${displayLabel(state)}）`}</span>
          </Fragment>
        );
      })}
    </>
  );
  const hint =
    !waits &&
    [
      block && shortReason(block),
      (display.passiveWait || display.state === "no_question" || display.read || display.answer) &&
        (display.answer === "pending" ? pendingAnswerNotice : display.summary),
    ]
      .filter(Boolean)
      .join(" · ");
  const attention = awaitsPersonOn(t, display) || !!needsAction(block, diagnostics);
  const selected = requestedThread === t.thread;
  return (
    <li>
      <a
        href={threadHash(project, t.thread)}
        onClick={(event) => {
          if (
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.altKey ||
            event.shiftKey
          )
            return;
          event.preventDefault();
          openThread(t.thread);
        }}
        aria-current={selected || undefined}
        className={`thread-row${selected ? " is-selected" : ""}${!label && attention ? " needs-you" : ""}`}
      >
        <div className="thread-row-head">
          <span className="thread-row-title">
            {t.title ? <Phrases text={t.title} /> : <IdText text={t.thread} />}
          </span>
          {cards > 0 && <span className="badge badge-alert">質問 {cards}</span>}
        </div>
        <div className="thread-row-meta">
          <span className="id-text">{t.thread}</span>
          <AgentModel
            agent={t.agent}
            model={t.model}
            effort={t.effort}
            ranModel={t.ranModel ?? null}
            className=""
          />
          {t.handedTo && <Badge tone="teal">引き継ぎ済み → {t.handedTo}</Badge>}
          {t.deliveryHold && t.state !== "done" && (
            <Badge tone="amber" className="whitespace-nowrap">
              納品前確認（{holdSource(t.deliveryHold)}）
            </Badge>
          )}
          {auto ? (
            <Badge tone="subtle" className="auto-wait-badge">
              <AutoWaitText label={auto} />
            </Badge>
          ) : label ? (
            <ThreadProcessingBadge id={t.thread} />
          ) : (
            t.delivery && (
              <Badge
                tone={othersHoldDelivery(t.delivery) ? "subtle" : "amber"}
                className="max-w-full whitespace-normal! [overflow-wrap:anywhere]"
              >
                {deliveryText(t.delivery.label)}
              </Badge>
            )
          )}
        </div>
        {(t.state === "failed" || t.state === "paused") && t.reason && (
          <div className="thread-row-reason">理由　{clip(t.reason, 90)}</div>
        )}
        {(waits || hint || undelivered.total > 0 || verifyState === "running") && (
          <div
            className="thread-row-hint"
            data-guidance={
              (block?.kind === "waiting_after" && block.worktreeBlocked) ||
              !!t.undelivered.length ||
              !!display.passiveWait ||
              display.state === "no_question" ||
              !!display.read ||
              !!display.answer
            }
            data-human={
              display.state === "no_question" ||
              display.state === "read_setup" ||
              !!needsAction(block, diagnostics)
            }
          >
            {[
              undelivered.total > 0 && `届け待ち ${undelivered.total} 件`,
              waits || hint,
              t.undelivered[0] && pendingPreview(t.undelivered[0]),
              verifyState === "running" && block?.kind !== "verify_running" && "検査中",
            ]
              .filter(Boolean)
              .map((part, i) => (
                <Fragment key={i}>
                  {i > 0 && " · "}
                  {typeof part === "string" ? <IdText text={part} /> : part}
                </Fragment>
              ))}
          </div>
        )}
        {t.unchanged ? (
          <>
            <div className="thread-row-hint" data-guidance={t.unchanged.dirty}>
              {unchangedLabel(t.unchanged)}
              {t.state !== "done" && " · " + unchangedWait(t.unchanged)}
            </div>
            {t.unchanged.first && <div className="thread-row-preview">{t.unchanged.first}</div>}
          </>
        ) : (
          t.lastPost && (
            <div className="thread-row-preview">{clip(t.lastPost.replace(/\s+/g, " "), 90)}</div>
          )
        )}
      </a>
    </li>
  );
}

export function ThreadList({ threads }: { threads: ThreadView[] }) {
  const { inFlightByThread, hubDeliveryByThread, diagnosticByThread } = useWorkspace();
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const matches = threads.filter((t) =>
    [t.title, t.thread, t.branch].some((field) => field?.toLowerCase().includes(query)),
  );
  const groups = new Map<string, ThreadView[]>();
  const needsYou = new Set<string>();
  for (const t of matches) {
    const { display } = diagnosticByThread.get(t.thread)!;
    const action = inFlightByThread.get(t.thread);
    // What the hub takes in alone gets its own quiet group, so "確認待ち" counts only what waits
    // on the person, as the list tab does.
    const key = autoWaitOf(t, action)
      ? "auto"
      : hubDeliveryByThread.has(t.thread) || isThreadFinishing(action)
        ? "processing"
        : Object.hasOwn(DISPLAY_LABELS, display.state)
          ? display.state
          : "other";
    if (key !== "processing" && key !== "auto" && awaitsPersonOn(t, display)) needsYou.add(key);
    const group = groups.get(key);
    if (group) group.push(t);
    else groups.set(key, [t]);
  }
  const active = !query && threads.some((t) => t.state !== "done");
  return (
    <section className="pane pane-list" aria-label="スレッド一覧">
      <div className="pane-head">
        <h2 className="pane-title">
          <ListTree aria-hidden="true" className="size-4" />
          スレッド一覧
        </h2>
        <span className="muted small">{matches.length} 件</span>
      </div>
      <div className="pane-scroll">
        <input
          className="thread-search"
          type="search"
          aria-label="スレッドを検索"
          placeholder="名前・ID・ブランチで検索"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {!matches.length && (
          <p className="muted small">
            {query
              ? "一致するスレッドはありません。検索条件を変えてください。"
              : "調整役に依頼すると、作成されたスレッドがここに表示されます。"}
          </p>
        )}
        <div className="thread-groups">
          {Array.from(groups, ([state, group]) => {
            const heading = (
              <div className="group-head">
                {state === "processing" ? (
                  <Badge tone="teal">処理中</Badge>
                ) : state === "auto" ? (
                  <Badge tone="subtle">自動取り込み待ち</Badge>
                ) : state === "other" ? (
                  <span className="badge">その他</span>
                ) : (
                  <StateBadge state={state} />
                )}
                <span className="group-count">{group.length} 件</span>
              </div>
            );
            const list = (
              <ul className="thread-list">
                {group.map((t) => (
                  <ThreadRow key={t.thread} t={t} />
                ))}
              </ul>
            );
            return active && state === "done" ? (
              <details key={state} className="group group-done">
                <summary>{heading}</summary>
                {list}
              </details>
            ) : (
              <div key={state} className={needsYou.has(state) ? "group group-attention" : "group"}>
                {heading}
                {list}
              </div>
            );
          })}
        </div>
        <LibraryEntry />
      </div>
    </section>
  );
}
