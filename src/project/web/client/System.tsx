import { createContext, useContext, useState, useEffect, useRef, type ReactNode } from "react";
import { api, signOptions, errorText } from "./data.ts";
import type { ChallengeResponse } from "../types.ts";
import { useStatus } from "./Shell.tsx";

type Service = {
  gitHead?: string | null;
  generation: string | null;
  updateAvailable: boolean;
  running: boolean;
};
type Snapshot = { staticHash: string; web: Service; hub: Service };
const System = createContext<{
  state: Snapshot | null;
  changed: boolean;
  refresh: (s: Snapshot) => void;
}>({ state: null, changed: false, refresh: () => {} });
export function SystemProvider({ children }: { children: ReactNode }) {
  const [state, refresh] = useState<Snapshot | null>(null);
  const initial = useRef<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const source = new EventSource("/api/events");
    const accept = (snapshot: Snapshot) => {
      initial.current ??= snapshot.staticHash;
      refresh(snapshot);
    };
    source.addEventListener("system", (event) => {
      const snapshot: Snapshot = JSON.parse(event.data);
      accept(snapshot);
    });
    source.addEventListener("error", () => {
      if (initial.current === null)
        void api<Snapshot>("/api/system", undefined, controller.signal)
          .then((snapshot) => {
            if (!controller.signal.aborted && initial.current === null) accept(snapshot);
          })
          .catch(() => {});
    });
    return () => {
      controller.abort();
      source.close();
    };
  }, []);
  return (
    <System.Provider
      value={{ state, refresh, changed: !!state && initial.current !== state.staticHash }}
    >
      {children}
    </System.Provider>
  );
}
function formEdited() {
  return Array.from(
    document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
      "form:not(.composer) input,form select,form:not(.composer) textarea",
    ),
  ).some((field) => {
    if (field instanceof HTMLSelectElement)
      return (
        field.selectedIndex !==
        Math.max(
          0,
          Array.from(field.options).findIndex((o) => o.defaultSelected),
        )
      );
    if (field instanceof HTMLInputElement && ["checkbox", "radio"].includes(field.type))
      return field.checked !== field.defaultChecked;
    return field.value !== field.defaultValue;
  });
}
export function SystemMenu() {
  const { state, changed, refresh } = useContext(System);
  const [busy, setBusy] = useState(false);
  const [webRestarted, setWebRestarted] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const composing = useRef(false);
  const say = useStatus();
  const reloadBlocked = () =>
    composing.current ||
    !!document.querySelector(
      '[data-dirty="true"],[data-pending="true"],[data-streaming="true"],.composer textarea:disabled:not([data-archived]),[data-signing="true"]',
    ) ||
    formEdited();
  const reload = () => {
    if (reloadBlocked()) return;
    if (window.dispatchEvent(new Event("casm-save-drafts", { cancelable: true })))
      location.reload();
    else say("下書きを退避できませんでした", "error");
  };
  useEffect(() => {
    const start = () => {
      composing.current = true;
    };
    const end = () => {
      composing.current = false;
    };
    document.addEventListener("compositionstart", start);
    document.addEventListener("compositionend", end);
    return () => {
      document.removeEventListener("compositionstart", start);
      document.removeEventListener("compositionend", end);
    };
  }, []);
  useEffect(() => {
    if (!changed && !webRestarted) return;
    const check = () => {
      const locked = busy || reloadBlocked();
      setBlocked(locked);
      if (
        !locked &&
        (webRestarted || (document.hidden && !document.querySelector('[data-drafts="true"]')))
      )
        reload();
    };
    check();
    const timer = setInterval(check, 300);
    return () => clearInterval(timer);
  }, [changed, busy, webRestarted]);
  async function restart(target: "web" | "hub") {
    const generation = state?.[target].generation;
    if (!generation || busy) return;
    setBusy(true);
    try {
      const options = await api<ChallengeResponse & { opId: string }>(
        "/api/system/restart-challenge",
        { target, generation },
      );
      const credential = await signOptions(options);
      await api("/api/system/restart", { credential, opId: options.opId });
      const deadline = AbortSignal.timeout(20_000);
      while (!deadline.aborted) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const current = await api<Snapshot>("/api/system", undefined, deadline).catch(() => null);
        if (current?.[target].generation && current[target].generation !== generation) {
          refresh(current);
          say((target === "web" ? "Web" : "Hub") + " を再起動しました", "ok");
          if (target === "web") setWebRestarted(true);
          return;
        }
      }
      throw new Error("再起動後の世代を確認できませんでした");
    } catch (error) {
      say(errorText(error), "error");
    } finally {
      setBusy(false);
    }
  }
  if (!state) return null;
  return (
    <>
      {changed && (
        <button disabled={busy || blocked} onClick={reload}>
          画面を更新
        </button>
      )}
      <details className="system-menu">
        <summary>
          システム{(state.web.updateAvailable || state.hub.updateAvailable) && "（更新あり）"}
        </summary>
        <div className="system-actions">
          {(["web", "hub"] as const).map((target) => (
            <div key={target}>
              <span>
                {state[target].running ? "稼働中" : "停止中"} ·{" "}
                {state[target].updateAvailable ? "更新あり" : "更新なし"}
              </span>
              {state[target].gitHead && (
                <code title={state[target].gitHead}>{state[target].gitHead.slice(0, 12)}</code>
              )}
              <button
                type="button"
                disabled={!state[target].running || busy}
                className={state[target].updateAvailable ? "btn-primary" : "btn-secondary"}
                onClick={() => restart(target)}
              >
                {target === "web" ? "Web" : "Hub"} 再起動
              </button>
            </div>
          ))}
        </div>
      </details>
    </>
  );
}
