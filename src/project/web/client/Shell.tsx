import { AlertCircle, CheckCircle2, Info, RefreshCw, Terminal, X } from "lucide-react";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { SystemMenu } from "./System.tsx";
import { errorText } from "./data.ts";
import { HOME_HASH, projectHash } from "./model/routes.ts";
import { initTheme } from "./theme.ts";
import { buttonVariants, cn } from "./ui/index.tsx";

initTheme();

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
            <span className="brand-mark" aria-hidden="true">
              <Terminal className="size-3.5" />
            </span>
            <span>casm</span>
          </a>
          <span id="where" className="where">
            {(project || enroll) && (
              <>
                <span className="sep" aria-hidden="true">
                  /
                </span>
                {project && thread ? (
                  <a href={projectHash(project)} className="crumb-link" title={project}>
                    {project}
                  </a>
                ) : (
                  <span className="crumb-current" title={project ?? "passkey の登録"}>
                    {project ?? "passkey の登録"}
                  </span>
                )}
              </>
            )}
            {thread && (
              <>
                <span className="sep" aria-hidden="true">
                  /
                </span>
                <span className="crumb-current" title={thread}>
                  {thread}
                </span>
              </>
            )}
          </span>
        </nav>
        <div className="header-actions">
          <span
            id="connection"
            className={connection ? `conn conn-${connection}` : "conn"}
            aria-live="polite"
            hidden={!connection}
            title="リアルタイム更新ストリームの状態"
          >
            {connection &&
              { connecting: "接続中…", connected: "接続中", reconnecting: "再接続中" }[connection]}
          </span>
          {!enroll && <SystemMenu />}
          <button
            type="button"
            id="refresh"
            aria-label="最新状態を再取得"
            title={busy ? "最新状態を取得中…" : "最新状態を再取得"}
            className={cn(buttonVariants({ variant: "secondary", size: "icon" }), "shrink-0")}
            hidden={enroll || !refresh}
            disabled={busy}
            onClick={reload}
          >
            <RefreshCw className={cn("size-3.5", busy && "animate-spin")} aria-hidden="true" />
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
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <span className="shrink-0" aria-hidden="true">
            {message.tone === "ok" ? (
              <CheckCircle2 className="size-4 text-[var(--green-fg)]" />
            ) : message.tone === "error" ? (
              <AlertCircle className="size-4 text-[var(--red-fg)]" />
            ) : (
              <Info className="size-4 text-[var(--accent-fg)]" />
            )}
          </span>
          <span id="status-text" className="status-text">
            {message.text}
          </span>
        </div>
        <button
          type="button"
          id="status-close"
          className="status-close"
          aria-label="閉じる"
          onClick={() => say("")}
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      </div>
    </Status.Provider>
  );
}
