import { useUpgrade } from "./useUpgrade.ts";
import {
  ArrowDownToLine,
  ChevronDown,
  GitCommitHorizontal,
  Monitor,
  Moon,
  RotateCw,
  Server,
  Sun,
} from "lucide-react";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { ChallengeResponse } from "../types.ts";
import { PushSettings } from "./PushSettings.tsx";
import { useStatus } from "./Shell.tsx";
import { api, errorText, signOptions } from "./data.ts";
import { useTheme, type ThemeMode } from "./theme.ts";
import { Badge, Button, CopyCommandButton, Popover, buttonVariants, cn } from "./ui/index.tsx";

type Service = {
  gitHead?: string | null;
  generation: string | null;
  updateAvailable: boolean;
  running: boolean;
  restarting?: boolean;
};
type Snapshot = { upgrading?: boolean; staticHash: string; web: Service; hub: Service };

const System = createContext<{
  state: Snapshot | null;
  changed: boolean;
  refresh: (s: Snapshot) => void;
}>({ state: null, changed: false, refresh: () => {} });

export function SystemProvider({ children }: { children: ReactNode }) {
  const [state, refresh] = useState<Snapshot | null>(null);
  // A server running the previous builder can still serve the new HTML template.
  const stamp = document.documentElement.dataset.staticHash ?? "";
  const loadedHash = useRef(/^[a-f0-9]{64}$/.test(stamp) ? stamp : null);
  useEffect(() => {
    const controller = new AbortController();
    const source = new EventSource("/api/events");
    let received = false;
    const accept = (snapshot: Snapshot) => {
      loadedHash.current ??= snapshot.staticHash;
      received = true;
      refresh(snapshot);
    };
    source.addEventListener("system", (event) => {
      const snapshot: Snapshot = JSON.parse(event.data);
      accept(snapshot);
    });
    source.addEventListener("error", () => {
      if (!received)
        void api<Snapshot>("/api/system", undefined, controller.signal)
          .then((snapshot) => {
            if (!controller.signal.aborted && !received) accept(snapshot);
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
      value={{ state, refresh, changed: !!state && loadedHash.current !== state.staticHash }}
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
    // Controlled forms compare to their saved settings, which may select a later option.
    if (field.form?.hasAttribute("data-dirty")) return false;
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

const THEME_OPTIONS: readonly { id: ThemeMode; label: string; Icon: typeof Monitor }[] = [
  { id: "auto", label: "自動", Icon: Monitor },
  { id: "light", label: "ライト", Icon: Sun },
  { id: "dark", label: "ダーク", Icon: Moon },
];

export function SystemMenu() {
  const { state, changed, refresh } = useContext(System);
  const [theme, setTheme] = useTheme();
  const [restarting, setRestarting] = useState<"web" | "hub">();
  const hasUpdate = Boolean(state && (state.web.updateAvailable || state.hub.updateAvailable));
  const upgrade = useUpgrade(!!state?.upgrading, hasUpdate);
  const busy =
    restarting !== undefined ||
    upgrade.busy ||
    (!upgrade.completed && !!(state?.hub.restarting || state?.web.restarting));
  const [manualRestarted, setManualRestarted] = useState(false);
  const webRestarted = manualRestarted || upgrade.completed;
  const [blocked, setBlocked] = useState(false);
  const composing = useRef(false);
  const reloading = useRef(false);
  const [retry, setRetry] = useState(false);
  const say = useStatus();

  const reloadBlocked = () =>
    composing.current ||
    !!document.querySelector(
      '[data-dirty="true"],[data-pending="true"],[data-streaming="true"],.composer textarea:disabled:not([data-archived]),[data-signing="true"]',
    ) ||
    formEdited();

  const reload = () => {
    if (reloading.current || reloadBlocked()) return;
    if (!window.dispatchEvent(new Event("casm-save-drafts", { cancelable: true }))) {
      setRetry(true);
      say("下書きを退避できませんでした", "error");
      return;
    }
    reloading.current = true;
    window.dispatchEvent(new Event("casm-save-reading"));
    if (changed) {
      // A stale HTML response must not trigger another reload of this entry.
      history.replaceState({ ...history.state, casmReload: state?.staticHash }, "");
    }
    location.reload();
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
      if (!locked && !retry && (!changed || history.state?.casmReload !== state?.staticHash))
        reload();
    };
    check();
    const timer = setInterval(check, 300);
    return () => clearInterval(timer);
  }, [changed, busy, webRestarted, retry, state?.staticHash]);

  async function restart(target: "web" | "hub") {
    const generation = state?.[target].generation;
    if (!generation || busy) return;
    setRestarting(target);
    try {
      const latest = await api<Snapshot>("/api/system");
      refresh(latest);
      if (
        latest[target].generation !== generation ||
        latest[target].restarting ||
        latest.upgrading
      ) {
        say("稼働状態が変わりました。最新の状態を確認してください", "info");
        return;
      }
      const options = await api<ChallengeResponse & { opId: string }>(
        "/api/system/restart-challenge",
        { target, generation },
      );
      const credential = await signOptions(options);
      await api("/api/system/restart", { credential, opId: options.opId });
      const deadline = AbortSignal.timeout(35_000);
      while (!deadline.aborted) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const current = await api<Snapshot>("/api/system", undefined, deadline).catch(() => null);
        if (
          current?.[target].generation &&
          current[target].generation !== generation &&
          !current[target].updateAvailable
        ) {
          refresh(current);
          say((target === "web" ? "Web" : "Hub") + " を再起動しました", "ok");
          if (target === "web") setManualRestarted(true);
          return;
        }
      }
      throw new Error("再起動後の世代を確認できませんでした");
    } catch (error) {
      await api<Snapshot>("/api/system")
        .then(refresh)
        .catch(() => {});
      say(
        /[ぁ-んァ-ヶ一-龠]/.test(errorText(error))
          ? errorText(error)
          : "再起動を確認できませんでした。稼働状態を確認して再試行してください",
        "error",
      );
    } finally {
      setRestarting(undefined);
    }
  }

  return (
    <>
      {!busy && (retry || (changed && !webRestarted)) && (
        <button
          type="button"
          disabled={busy || blocked}
          onClick={reload}
          title="新しい画面を読み込む（静的更新）"
          aria-label="新しい画面を読み込む（静的更新）"
          className={buttonVariants({ variant: "amberSoft", size: "xs" })}
        >
          <ArrowDownToLine className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="static-update-label">新しい画面を読み込む</span>
        </button>
      )}
      <Popover
        label="システムと表示設定"
        onOpenChange={upgrade.setOpen}
        trigger={
          <>
            <Server className="size-3.5 text-[var(--muted)] shrink-0" aria-hidden="true" />
            <span
              className={
                upgrade.busy ? "system-trigger-label" : "system-trigger-label max-[440px]:sr-only"
              }
            >
              {upgrade.busy ? "更新中…" : "システム"}
            </span>
            {hasUpdate && (
              <>
                <span className="system-dot" aria-hidden="true" />
                <span className="sr-only">（更新あり）</span>
              </>
            )}
            <ChevronDown className="size-3" aria-hidden="true" />
          </>
        }
      >
        <div className="space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold tracking-wide text-[var(--muted)]">
              サービス稼働状態
            </span>
            {hasUpdate && <Badge tone="amber">新しいコードあり</Badge>}
          </div>

          <section
            className="space-y-1.5 rounded-lg border border-[var(--border)] p-2.5 text-xs"
            aria-label="配信版の更新"
          >
            <div aria-live="polite" className="space-y-1">
              {upgrade.message && (
                <div className={upgrade.failed ? "text-[var(--red)]" : "font-semibold"}>
                  {upgrade.message}
                </div>
              )}
              {upgrade.busy && upgrade.reconnecting && (
                <Button size="xs" variant="secondary" onClick={upgrade.refresh}>
                  再接続を試す
                </Button>
              )}
              {!upgrade.busy && (
                <div className="flex items-center justify-between gap-2">
                  <strong>{upgrade.summary}</strong>
                  <Button
                    size="xs"
                    variant="secondary"
                    disabled={busy || upgrade.checking}
                    onClick={upgrade.refresh}
                  >
                    再確認
                  </Button>
                </div>
              )}
              {upgrade.error && (
                <div className="break-words text-[var(--red)]">{upgrade.error}</div>
              )}
            </div>
            {(upgrade.info?.needed || upgrade.signing) && (
              <>
                <p className="m-0 text-[var(--muted)]">
                  パスキーで承認すると、ビルド後に Web を再起動します。Hub
                  は変更があれば先に再起動します。実行中のスレッドは継続します。
                </p>
                <Button
                  size="xs"
                  variant="primary"
                  className="mt-1.5 w-full"
                  disabled={busy || !upgrade.canStart}
                  pending={upgrade.signing ? "本人確認中…" : undefined}
                  onClick={upgrade.start}
                >
                  <ArrowDownToLine className="size-3" aria-hidden="true" />
                  main（{upgrade.info?.to.slice(0, 8)}）に更新{upgrade.failed ? "（再試行）" : ""}
                </Button>
              </>
            )}
          </section>

          {state ? (
            <div className="space-y-2">
              {(["web", "hub"] as const).map((target) => {
                const svc = state[target];
                const transitioning =
                  svc.restarting || restarting === target || upgrade.phase === target;
                const title = target === "web" ? "Web" : "Hub";
                return (
                  <div
                    key={target}
                    className="rounded-lg border border-[var(--border)] bg-[var(--bg-subtle)] p-2.5 space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 whitespace-nowrap">
                        <span
                          aria-hidden="true"
                          className={cn(
                            "size-2 rounded-full shrink-0",
                            transitioning
                              ? "bg-[var(--amber)]"
                              : svc.running
                                ? "bg-[var(--green)]"
                                : "bg-[var(--red)]",
                          )}
                        />
                        <h3 className="m-0 text-sm font-bold text-[var(--fg)]">{title}</h3>
                        <Badge tone={transitioning ? "amber" : svc.running ? "green" : "red"}>
                          {transitioning ? "再起動中…" : svc.running ? "稼働中" : "停止中"}
                        </Badge>
                        {transitioning ? null : svc.updateAvailable ? (
                          <Badge tone="amber">再起動待ち</Badge>
                        ) : (
                          <Badge tone="subtle">変更なし</Badge>
                        )}
                      </div>
                      <Button
                        variant={svc.updateAvailable && svc.running ? "primary" : "secondary"}
                        size="xs"
                        disabled={!svc.running || !svc.generation || busy}
                        pending={restarting === target ? "再起動中…" : undefined}
                        onClick={() => restart(target)}
                      >
                        <RotateCw className="size-3" aria-hidden="true" />
                        <span>{title} 再起動</span>
                      </Button>
                    </div>

                    <div className="flex items-center gap-1.5 text-[11px] text-[var(--muted)]">
                      <GitCommitHorizontal className="size-3.5 shrink-0" aria-hidden="true" />
                      <span>コミット</span>
                      <code
                        title={svc.gitHead ?? undefined}
                        className="px-1.5 py-0.5 text-[11px] font-mono bg-[var(--bg-surface)]"
                      >
                        {svc.gitHead?.slice(0, 10) ?? "不明"}
                      </code>
                    </div>

                    {target === "hub" && !transitioning && !svc.running && (
                      <div className="pt-1.5 border-t border-[var(--border)] space-y-1">
                        <div className="text-[11px] text-[var(--fg-secondary)]">
                          端末で Hub を起動
                        </div>
                        <CopyCommandButton
                          command="casm hub run"
                          className="w-full justify-between"
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="m-0 rounded-lg border border-[var(--border)] bg-[var(--bg-subtle)] px-2.5 py-2 text-xs text-[var(--muted)]">
              システム状態を取得しています…
            </p>
          )}

          <div className="pt-2 border-t border-[var(--border)] space-y-1.5">
            <div className="text-xs font-bold tracking-wide text-[var(--muted)]">表示テーマ</div>
            <div
              className="grid grid-cols-3 gap-1 rounded-lg border border-[var(--border)] bg-[var(--bg-subtle)] p-1"
              role="group"
              aria-label="表示テーマ"
            >
              {THEME_OPTIONS.map(({ id, label, Icon }) => {
                const active = theme === id;
                return (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setTheme(id)}
                    className={cn(
                      "inline-flex items-center justify-center gap-1 rounded-md px-2 py-1 text-xs font-semibold min-h-7 transition-colors cursor-pointer",
                      active
                        ? "bg-[var(--bg-surface)] text-[var(--fg)] shadow-xs border border-[var(--border-strong)]"
                        : "border border-transparent text-[var(--muted)] hover:text-[var(--fg)]",
                    )}
                  >
                    <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <PushSettings />
        </div>
      </Popover>
    </>
  );
}
