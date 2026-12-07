import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { SystemMenu } from "./System.tsx";
import { errorText } from "./data.ts";
import { HOME_HASH, projectHash } from "./model/routes.ts";

type Tone = "info" | "ok" | "error";
const Status = createContext<(text: string, tone?: Tone) => void>(() => {});
export const useStatus = () => useContext(Status);

type ShellProps = {
  children: ReactNode;
  project?: string;
  thread?: string | undefined;
  enroll?: boolean;
  home?: string;
  connection?: undefined | "connecting" | "connected" | "reconnecting";
  refresh?: () => Promise<unknown>;
  refreshError?: Error | null;
};
export function Shell({
  children,
  project,
  thread,
  enroll,
  home = HOME_HASH,
  connection,
  refresh,
  refreshError,
}: ShellProps) {
  const [message, setMessage] = useState({ text: "", tone: "info" as Tone });
  useEffect(() => {
    if (refreshError) setMessage({ text: errorText(refreshError), tone: "error" });
  }, [refreshError]);
  const [busy, setBusy] = useState(false);
  const say = (text: string, tone: Tone = "info") => setMessage({ text, tone });
  useEffect(() => {
    document.title = [thread, project, enroll && "passkey の登録", "casm"]
      .filter(Boolean)
      .join(" - ");
  }, [thread, project, enroll]);
  const reload = async () => {
    if (!refresh) return;
    setBusy(true);
    try {
      await refresh();
      say("最新の状態を読み込みました");
    } catch (error) {
      say(`更新できなかった　${errorText(error)}`, "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Status.Provider value={say}>
      <header className="topbar">
        <nav className="breadcrumb" aria-label="現在位置">
          <a href={home} id="home" className="brand">
            casm
          </a>
          <span id="where" className="where">
            {(project || enroll) && (
              <>
                <span className="sep">/</span>
                {project && thread ? (
                  <a href={projectHash(project)} className="crumb-link">
                    {project}
                  </a>
                ) : (
                  <span className="crumb-current">{project ?? "passkey の登録"}</span>
                )}
              </>
            )}
            {thread && (
              <>
                <span className="sep">/</span>
                <span className="crumb-current">{thread}</span>
              </>
            )}
          </span>
        </nav>
        <div className="header-actions">
          {!enroll && <SystemMenu />}
          <span
            id="connection"
            className={connection ? `conn conn-${connection}` : "conn"}
            aria-live="polite"
            hidden={!connection}
          >
            {connection &&
              { connecting: "接続中…", connected: "接続中", reconnecting: "再接続中" }[connection]}
          </span>
          <button
            type="button"
            id="refresh"
            className="btn-secondary btn-sm"
            hidden={enroll}
            disabled={busy}
            onClick={reload}
          >
            {busy ? "更新中…" : "更新"}
          </button>
        </div>
      </header>
      <main id="main">{children}</main>
      <div
        id="status"
        className={message.text ? `status status-${message.tone}` : "status"}
        role="status"
        aria-live="polite"
        hidden={!message.text}
      >
        <span id="status-text" className="status-text">
          {message.text}
        </span>
        <button
          type="button"
          id="status-close"
          className="status-close"
          aria-label="閉じる"
          onClick={() => say("")}
        >
          ×
        </button>
      </div>
    </Status.Provider>
  );
}
