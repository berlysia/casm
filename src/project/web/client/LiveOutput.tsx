import { useQueryClient } from "@tanstack/react-query";
import { Check, ChevronUp, Loader2, Terminal, Zap } from "lucide-react";
import { createContext, useContext, useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import type { LiveSnapshot } from "../types.ts";
import type { Conversation } from "./model/timeline.ts";
import { SanitizedContent } from "./SanitizedContent.tsx";
import { projectKey, threadBase } from "./data.ts";
import { Badge } from "./ui/index.tsx";
import { useWorkspace } from "./workspace-context.ts";

export const LiveMessageTarget = createContext<HTMLDivElement | null>(null);
// Set by the coordinator's composer while a running turn accepts an interrupting message.
export const InterruptCoordinator = createContext<(() => void) | null>(null);

type Progress = NonNullable<Conversation["progress"]>;

// A strip of one fixed height under the conversation. It stays when nothing is running, so the
// conversation and the composer keep their places as the work starts and ends.
export function WorkingSlot({
  working,
  thread,
  turn,
  main = false,
  progress,
}: {
  working: boolean;
  thread: string;
  turn: number;
  main?: boolean;
  progress?: Progress | null | undefined;
}) {
  return (
    <div className="working-slot" data-working={working}>
      {working && (
        <LiveOutput key={`${thread}-${turn}`} thread={thread} main={main} progress={progress} />
      )}
    </div>
  );
}

function LiveOutput({
  thread,
  main,
  progress,
}: {
  thread: string;
  main: boolean;
  progress?: Progress | null | undefined;
}) {
  const { project } = useWorkspace();
  const cache = useQueryClient();
  const messageTarget = useContext(LiveMessageTarget);
  const interrupt = useContext(InterruptCoordinator);
  const [snapshot, setSnapshot] = useState<LiveSnapshot>();
  const [closed, setClosed] = useState(false);
  const [status, setStatus] = useState("");
  const [open, setOpen] = useState(false);
  const panel = useId();
  useEffect(() => {
    const stream = new EventSource(threadBase(project, thread) + "/live");
    stream.addEventListener("live", (event) => {
      const next: LiveSnapshot = JSON.parse(event.data);
      // The thread query controls the handoff to recorded conversation rows.
      if (next.running) setSnapshot(next);
      setStatus("");
    });
    stream.addEventListener("done", () => {
      stream.close();
      setClosed(true);
      void cache.invalidateQueries({ queryKey: projectKey(project) });
    });
    stream.addEventListener("error", () => {
      const ended = stream.readyState === EventSource.CLOSED;
      setClosed(ended);
      setStatus(ended ? "作業ログの接続が終了しました" : "作業ログに再接続中…");
    });
    return () => stream.close();
  }, [cache, project, thread]);
  const message = snapshot?.text.trim() && (
    <div className="live-progress msg msg-left" role="status">
      <span className="live-progress-label">作業中の発言</span>
      <SanitizedContent className="msg-bubble" text={snapshot.text} limit={Infinity} />
    </div>
  );
  const steps = snapshot?.steps ?? [];
  // One line names what is happening now: the declared step first, then the latest tool call.
  const current =
    progress?.find((step) => step.status === "doing")?.text ||
    steps.findLast((step) => step.state !== "done")?.label ||
    steps.at(-1)?.label ||
    status;
  const hasLog = !!(steps.length || progress?.length || status || snapshot?.truncated);
  return (
    <>
      {messageTarget && message && createPortal(message, messageTarget)}
      <div
        className="working"
        data-streaming={!closed && (snapshot?.running ?? true)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && open) {
            e.stopPropagation();
            setOpen(false);
          }
        }}
      >
        <span className="working-dots" aria-hidden="true">
          <span className="dot" />
          <span className="dot" />
          <span className="dot" />
        </span>
        <span className="working-text" role="status" aria-live="polite">
          {main && "調整役が"}作業中…
        </span>
        <span className="working-now" title={current || undefined}>
          {current}
        </span>
        <button
          type="button"
          className="working-toggle"
          aria-expanded={open}
          aria-controls={panel}
          disabled={!hasLog}
          onClick={() => setOpen(!open)}
        >
          <Terminal className="size-3.5 text-[var(--teal-fg)]" aria-hidden="true" />
          <span>作業ログ</span>
          {steps.length ? <Badge tone="subtle">{steps.length}</Badge> : null}
          <ChevronUp className="size-3.5" aria-hidden="true" />
        </button>
        {main && interrupt && (
          <button type="button" className="working-toggle" onClick={interrupt}>
            <Zap className="size-3.5 text-[var(--teal-fg)]" aria-hidden="true" />
            <span>割り込む</span>
          </button>
        )}
        <div id={panel} className="working-panel" hidden={!open}>
          {!!progress?.length && (
            <ul className="progress-list">
              {progress.map((step, i) => (
                <li key={i} className={`progress-item progress-${step.status || "todo"}`}>
                  <span className="progress-mark">
                    {step.status === "done" ? "✓" : step.status === "doing" ? "▶" : "○"}
                  </span>
                  <span>{step.text}</span>
                </li>
              ))}
            </ul>
          )}
          {status && <p className="muted small my-1.5">{status}</p>}
          {!!steps.length && (
            <ol className="mt-2 space-y-1.5 pl-4 text-xs">
              {steps.map((step) => (
                <li key={step.id} className="space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {step.state === "done" ? (
                      <Check
                        className="size-3 text-[var(--green-fg)] shrink-0"
                        aria-hidden="true"
                      />
                    ) : (
                      <Loader2
                        className="size-3 animate-spin text-[var(--teal-fg)] shrink-0"
                        aria-hidden="true"
                      />
                    )}
                    <span className="font-medium text-[var(--fg)]">{step.label}</span>
                    <small className="text-[11px] text-[var(--muted)]">
                      {step.kind} · {step.state === "done" ? "完了" : "実行中"}
                    </small>
                  </div>
                  {step.detail && <pre className="m-0 text-[11px]">{step.detail}</pre>}
                </li>
              ))}
            </ol>
          )}
          {snapshot?.truncated && <p className="muted small mt-1.5 mb-0">出力の一部を表示</p>}
        </div>
      </div>
    </>
  );
}
