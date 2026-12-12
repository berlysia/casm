import { useQueryClient } from "@tanstack/react-query";
import { Check, Loader2, Terminal } from "lucide-react";
import { createContext, useContext, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { LiveSnapshot } from "../types.ts";
import { SanitizedContent } from "./SanitizedContent.tsx";
import { projectKey, threadBase } from "./data.ts";
import { Badge } from "./ui/index.tsx";
import { useWorkspace } from "./workspace-context.ts";

export const LiveMessageTarget = createContext<HTMLDivElement | null>(null);

export function LiveOutput({ thread }: { thread: string }) {
  const { project } = useWorkspace();
  const cache = useQueryClient();
  const messageTarget = useContext(LiveMessageTarget);
  const [snapshot, setSnapshot] = useState<LiveSnapshot>();
  const [closed, setClosed] = useState(false);
  const [status, setStatus] = useState("");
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
  return (
    <>
      {messageTarget ? createPortal(message, messageTarget) : thread === "coord" && message}
      <details
        className="working-panel mt-2"
        data-streaming={!closed && (snapshot?.running ?? true)}
      >
        <summary className="cursor-pointer text-xs font-semibold text-[var(--fg-secondary)] inline-flex items-center gap-1.5">
          <Terminal className="size-3.5 text-[var(--teal-fg)]" aria-hidden="true" />
          <span>作業ログ</span>
          {snapshot?.steps.length ? <Badge tone="subtle">{snapshot.steps.length}</Badge> : null}
        </summary>
        {status && <p className="muted small my-1.5">{status}</p>}
        <ol className="mt-2 space-y-1.5 pl-4 text-xs">
          {snapshot?.steps.map((step) => (
            <li key={step.id} className="space-y-1">
              <div className="flex flex-wrap items-center gap-1.5">
                {step.state === "done" ? (
                  <Check className="size-3 text-[var(--green-fg)] shrink-0" aria-hidden="true" />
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
        {snapshot?.truncated && <p className="muted small mt-1.5 mb-0">出力の一部を表示</p>}
      </details>
    </>
  );
}
