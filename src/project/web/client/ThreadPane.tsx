import { Composer } from "./Composer.tsx";
import { useRef, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import type { ThreadResponse } from "../types.ts";
import { Chat, ChatScroll, DetailToggle, StateBadge } from "./Chat.tsx";
import { errorText, threadQuery } from "./data.ts";
import { diffFiles } from "./model/diff.ts";
import { projectHash } from "./model/routes.ts";
import { verdictLabel } from "./model/status.ts";
import { threadTimeline } from "./model/timeline.ts";
import { CloseSection, DiffSection, Verify } from "./Review.tsx";
import { useWorkspace, type Section } from "./workspace-context.ts";

function ClearButton() {
  const { project, setTab } = useWorkspace();
  return (
    <button
      type="button"
      className="btn-sm btn-ghost"
      aria-label="スレッドの選択を解除"
      title="選択を解除"
      onClick={() => {
        setTab("list");
        location.hash = projectHash(project);
      }}
    >
      × 閉じる
    </button>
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
      </div>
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
  const { project } = useWorkspace();
  const query = useQuery({ ...threadQuery(project, id), retryOnMount: false });
  return query.data ? <ThreadPane id={id} /> : <ThreadError error={query.error} />;
}

function Guide({ data }: { data: ThreadResponse }) {
  const { setSection, setTab } = useWorkspace();
  const { view } = data;
  let title = "待機中";
  let body: string | null = null;
  let actions: ReactNode;
  const button = (section: Section, label: string, primary = false) => (
    <button
      type="button"
      className={primary ? "btn-sm btn-primary" : "btn-sm"}
      onClick={() => setSection(section)}
    >
      {label}
    </button>
  );
  switch (view.state) {
    case "blocked":
      title = "質問に回答する";
      actions = (
        <button
          type="button"
          className="btn-sm btn-primary"
          onClick={() => {
            flushSync(() => setSection("chat"));
            document
              .querySelector(".pane-sub .card:not(.card-closed)")
              ?.scrollIntoView({ block: "center" });
          }}
        >
          質問を開く
        </button>
      );
      break;
    case "review_ready":
      title = "変更差分を確かめて閉じる";
      actions = (
        <>
          {data.diff && button("diff", "変更差分を見る", true)}
          {button("close", "スレッドを閉じる", !data.diff)}
        </>
      );
      break;
    case "failed":
      title = "失敗しました";
      body = view.reason;
      actions = (
        <>
          <button
            type="button"
            className="btn-sm"
            onClick={() => {
              flushSync(() => setTab("coord"));
              document.querySelector<HTMLTextAreaElement>(".pane-main textarea")?.focus();
            }}
          >
            調整役にやり直しを頼む
          </button>
          {button("diff", "変更差分を見る")}
          {button("close", "スレッドを閉じる")}
        </>
      );
      break;
    case "done": {
      const verdict = data.events.findLast((e) => e.kind === "thread.closed")?.verdict;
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
      <div className={`guide-box guide-${view.state}`}>
        <p className="guide-title">{title}</p>
        {body && <p className="guide-body small">{body}</p>}
        {view.state === "review_ready" && <Verify data={data} />}
        {actions && <div className="guide-actions">{actions}</div>}
      </div>
    </div>
  );
}

export function ThreadPane({ id }: { id: string }) {
  const { project, section: requested, setSection, detail, setDetail } = useWorkspace();
  const { data, error } = useSuspenseQuery(threadQuery(project, id));
  const { view, diff } = data;
  const follow = useRef(true);
  if (error) return <ThreadError error={error} />;
  const section = requested === "close" && view.state === "done" ? "chat" : requested;
  const sections = [
    { id: "chat", label: "会話" },
    { id: "diff", label: diff ? `差分 ${diffFiles(diff.files).length}` : "差分" },
    { id: "close", label: view.state === "done" ? "結果" : "閉じる" },
  ] as const;
  return (
    <>
      <div className="pane-head sub-head">
        <div className="pane-head-row">
          <h2 className="pane-title">{view.title || id}</h2>
          <ClearButton />
        </div>
        <div className="marks">
          <StateBadge state={view.state} />
          {[view.agent, id, view.branch, view.turns > 0 && view.turns + " ターン"].map(
            (v, i) =>
              v && (
                <span key={i} className="badge badge-subtle">
                  {v}
                </span>
              ),
          )}
          {view.tainted && <span className="badge badge-tainted">外を読んだ</span>}
        </div>
      </div>
      <Guide data={data} />
      <div className="sub-toolbar">
        <div className="segmented" role="tablist" aria-label="スレッドの表示">
          {sections.map((s) => (
            <button
              key={s.id}
              type="button"
              role="tab"
              aria-selected={section === s.id}
              className={section === s.id ? "seg-btn is-active" : "seg-btn"}
              onClick={() => {
                follow.current = true;
                setSection(s.id);
              }}
            >
              {s.label}
            </button>
          ))}
        </div>
        {section === "chat" && <DetailToggle checked={detail} change={setDetail} />}
      </div>
      {section === "chat" ? (
        <ChatScroll follow={follow}>
          <Chat conversation={threadTimeline(data, detail)} />
        </ChatScroll>
      ) : (
        <div key={section} className="pane-scroll chat-scroll">
          {section === "diff" ? <DiffSection data={data} /> : <CloseSection data={data} />}
        </div>
      )}
      {section === "chat" && view.state !== "done" && view.state !== "failed" && (
        <Composer thread={id} follow={follow} />
      )}
    </>
  );
}
