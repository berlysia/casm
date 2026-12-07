import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { LiveSnapshot } from "../types.ts";
import { projectKey, threadBase } from "./data.ts";
import { SanitizedContent } from "./SanitizedContent.tsx";
import { useWorkspace } from "./workspace-context.ts";

export function LiveOutput({ thread }: { thread: string }) {
  const { project } = useWorkspace();
  const cache = useQueryClient();
  const [snapshot, setSnapshot] = useState<LiveSnapshot>();
  const [closed, setClosed] = useState(false);
  const [status, setStatus] = useState("");
  useEffect(() => {
    const stream = new EventSource(threadBase(project, thread) + "/live");
    stream.addEventListener("live", (event) => {
      setSnapshot(JSON.parse(event.data));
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
  return (
    <>
      {snapshot?.text && (
        <SanitizedContent className="msg-bubble" text={snapshot.text} limit={Infinity} />
      )}
      <details className="working-panel" data-streaming={!closed && (snapshot?.running ?? true)}>
        <summary>作業ログ</summary>
        {status && <p>{status}</p>}
        <ol>
          {snapshot?.steps.map((step) => (
            <li key={step.id}>
              <span>{step.label}</span>{" "}
              <small>
                {step.kind} · {step.state === "done" ? "完了" : "実行中"}
              </small>
              {step.detail && <pre>{step.detail}</pre>}
            </li>
          ))}
        </ol>
        {snapshot?.truncated && <p>出力の一部を表示</p>}
      </details>
    </>
  );
}
