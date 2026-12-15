import { AlertCircle, CheckCircle2, Info, RefreshCw, Terminal, X } from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { DecisionBadge } from "./DecisionBadge.tsx";
import { SystemMenu } from "./System.tsx";
import { errorText } from "./data.ts";
import { HOME_HASH, projectHash } from "./model/routes.ts";
import { initTheme } from "./theme.ts";
import { Button, ProjectName } from "./ui/index.tsx";

initTheme();

type Tone = "info" | "ok" | "error" | "progress";
type Message = { text: string; tone: Tone };
const STATUS_TIMEOUT = 3750;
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
  const [message, setMessage] = useState<Message | null>(null);
  const status = useRef<HTMLDivElement>(null);
  const say = useCallback((text: string, tone: Tone = "info") => {
    // A fresh message object restarts dismissal even when the text and tone match.
    setMessage(text ? { text, tone } : null);
  }, []);
  useEffect(() => {
    if (refreshError) say(errorText(refreshError), "error");
  }, [refreshError, say]);
  const [busy, setBusy] = useState(false);

  useLayoutEffect(() => {
    if (!message || message.tone === "error" || message.tone === "progress") return;
    const el = status.current!;
    let hovered = el.matches(":hover");
    let focused = el.matches(":focus-within");
    let remaining = STATUS_TIMEOUT;
    let started = 0;
    let timer: number | undefined;

    const update = () => {
      if (hovered || focused) {
        if (timer === undefined) return;
        window.clearTimeout(timer);
        timer = undefined;
        remaining = Math.max(0, remaining - (performance.now() - started));
      } else if (timer === undefined) {
        started = performance.now();
        timer = window.setTimeout(
          () => setMessage((current) => (current === message ? null : current)),
          remaining,
        );
      }
    };
    const enter = () => {
      hovered = true;
      update();
    };
    const leave = () => {
      hovered = false;
      update();
    };
    const focus = () => {
      focused = true;
      update();
    };
    const blur = (event: FocusEvent) => {
      focused = event.relatedTarget instanceof Node && el.contains(event.relatedTarget);
      update();
    };
    el.addEventListener("mouseenter", enter);
    el.addEventListener("mouseleave", leave);
    el.addEventListener("focusin", focus);
    el.addEventListener("focusout", blur);
    update();
    return () => {
      window.clearTimeout(timer);
      el.removeEventListener("mouseenter", enter);
      el.removeEventListener("mouseleave", leave);
      el.removeEventListener("focusin", focus);
      el.removeEventListener("focusout", blur);
    };
  }, [message]);

  useEffect(() => {
    document.title = [thread, project, enroll && "passkey の登録", "casm"]
      .filter(Boolean)
      .join(" - ");
  }, [thread, project, enroll]);

  const reload = async () => {
    if (!refresh || busy) return;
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
                    <ProjectName name={project} />
                  </a>
                ) : (
                  <span className="crumb-current" title={project ?? "passkey の登録"}>
                    {project ? <ProjectName name={project} /> : "passkey の登録"}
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
          {project && <DecisionBadge project={project} />}
          <span
            id="connection"
            className={connection ? `conn conn-${connection}` : "conn"}
            aria-live="polite"
            hidden={!connection}
            title="リアルタイム更新ストリームの状態"
          >
            {connection && (
              <span className="max-[440px]:sr-only">
                {
                  { connecting: "接続中…", connected: "接続中", reconnecting: "再接続中" }[
                    connection
                  ]
                }
              </span>
            )}
          </span>
          {!enroll && <SystemMenu />}
          <Button
            id="refresh"
            aria-label={busy ? "最新状態を取得中…" : "最新状態を再取得"}
            title={busy ? "最新状態を取得中…" : "最新状態を再取得"}
            variant="secondary"
            size={busy ? "xs" : "icon"}
            className="shrink-0"
            hidden={enroll || !refresh}
            pending={busy ? "取得中…" : undefined}
            onClick={reload}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      </header>
      <main id="main">{children}</main>
      <div
        id="status"
        ref={status}
        className={
          message
            ? `status status-${message.tone === "progress" ? "info" : message.tone}`
            : "status"
        }
        role="status"
        aria-live="polite"
        hidden={!message}
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <span className="shrink-0" aria-hidden="true">
            {message?.tone === "ok" ? (
              <CheckCircle2 className="size-4 text-[var(--green-fg)]" />
            ) : message?.tone === "error" ? (
              <AlertCircle className="size-4 text-[var(--red-fg)]" />
            ) : (
              <Info className="size-4 text-[var(--accent-fg)]" />
            )}
          </span>
          <span id="status-text" className="status-text">
            {message?.text}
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
