import { CornerUpLeft, Send, X } from "lucide-react";
import type { QueueMessage, ThreadView } from "../../types.ts";
import { canSendToThread, type DeliveryDiagnostic } from "./model/diagnostics.ts";
import { DeliveryStatusBanner } from "./DeliveryStatusBanner.tsx";
import { Button } from "./ui/index.tsx";
import {
  createContext,
  startTransition,
  useActionState,
  useContext,
  useEffect,
  useMemo,
  useOptimistic,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, errorText, HttpError, projectKey, threadBase, updateQueue } from "./data.ts";
import { projectBase } from "./model/routes.ts";
import type { QueueChangeResponse, ThreadResponse } from "../types.ts";
import { useStatus } from "./Shell.tsx";
import { useThreadOperation, useWorkspace } from "./workspace-context.ts";

type Outgoing = { attempt: number; text: string };
type Receipt = Outgoing & { seq: number };
type DraftContent = { text: string; reply?: { seq: number; label: string } | undefined };
type DraftChoice = "combined" | "restored" | "original";
type Recovery = { restored: DraftContent; original: DraftContent; choice: DraftChoice };
type QueueAction = "withdraw" | "promote";
type Draft = DraftContent & {
  recovery?: Recovery | undefined;
  queueAction?: { seq: number; action: QueueAction } | undefined;
  settledAttempt: number;
  awaiting: Receipt[];
  sending?: Outgoing;
};
type Drafts = Record<string, Draft>;
const emptyDraft: Draft = { text: "", settledAttempt: 0, awaiting: [] };
const draftKey = (thread?: string) => (thread ? `thread/${thread}` : "coord");
const DraftContext = createContext<{
  values: Drafts;
  setValues: Dispatch<SetStateAction<Drafts>>;
  showSending: (update: { key: string; message: Outgoing; preset: boolean }) => void;
  sends: { next: number; active: Set<string> };
} | null>(null);

// Keep unsent text and pending sends with their recipient when a pane unmounts.
export function DraftProvider({ children }: { children: ReactNode }) {
  const { project } = useWorkspace();
  const storageKey = "casm.reloadDraft." + project;
  const [drafts, setValues] = useState<Drafts>(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? "{}") as Drafts;
      return Object.fromEntries(
        Object.entries(saved).map(([key, draft]) => [
          key,
          { ...emptyDraft, text: draft.text, reply: draft.reply, recovery: draft.recovery },
        ]),
      );
    } catch {
      return {};
    }
  });
  useEffect(() => {
    try {
      sessionStorage.removeItem(storageKey);
    } catch {
      // Composing and sending still work when the browser disables tab storage.
    }
    const save = (event: Event) => {
      try {
        const entries = Object.entries(drafts).filter(([, draft]) => draft.text || draft.reply);
        if (entries.length)
          sessionStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(entries)));
      } catch {
        event.preventDefault();
      }
    };
    window.addEventListener("casm-save-drafts", save);
    return () => window.removeEventListener("casm-save-drafts", save);
  }, [drafts, storageKey]);
  const sends = useRef({ next: 0, active: new Set<string>() }).current;
  const [values, showSending] = useOptimistic(drafts, (current, { key, message, preset }) => {
    const draft = current[key] ?? emptyDraft;
    // Other pending form actions can keep this optimistic update alive after this send settles.
    if (message.attempt <= draft.settledAttempt) return current;
    return { ...current, [key]: { ...draft, text: preset ? draft.text : "", sending: message } };
  });
  return (
    <DraftContext.Provider value={{ values, setValues, showSending, sends }}>
      <div
        className="draft-contents"
        data-drafts={Object.values(drafts).some((d) => !!d.text || !!d.reply)}
        data-pending={sends.active.size > 0}
      >
        {children}
      </div>
    </DraftContext.Provider>
  );
}

export function useOutgoingMessages(thread: string | undefined, history: ThreadResponse) {
  const { values, setValues } = useContext(DraftContext)!;
  const key = draftKey(thread);
  const { awaiting, sending } = values[key] ?? emptyDraft;
  const recorded = useMemo(
    () =>
      new Set(
        awaiting
          .filter(
            ({ seq }) =>
              // A withdrawn receipt can already be absent from the first normal history read.
              seq <= (history.cursor ?? 0) || history.events.some((event) => event.seq === seq),
          )
          .map(({ seq }) => seq),
      ),
    [awaiting, history.cursor, history.events],
  );
  useEffect(() => {
    if (!recorded.size) return;
    setValues((previous) => {
      const draft = previous[key] ?? emptyDraft;
      return {
        ...previous,
        [key]: { ...draft, awaiting: draft.awaiting.filter(({ seq }) => !recorded.has(seq)) },
      };
    });
  }, [key, recorded, setValues]);
  const outstanding = awaiting.filter(({ seq }) => !recorded.has(seq));
  return sending ? [...outstanding, sending] : outstanding;
}

export function useReply(thread?: string) {
  const { setValues } = useContext(DraftContext)!;
  const key = draftKey(thread);
  return (seq: number, label: string) => {
    const clean = label.replace(/\s+/g, " ").trim().slice(0, 200);
    setValues((previous) => ({
      ...previous,
      [key]: {
        ...(previous[key] ?? emptyDraft),
        reply: { seq, label: clean },
        recovery: undefined,
      },
    }));
    requestAnimationFrame(() => {
      document
        .querySelector<HTMLTextAreaElement>(thread ? ".pane-sub textarea" : ".pane-main textarea")
        ?.focus();
    });
  };
}

function recoveryContent({ restored, original, choice }: Recovery): DraftContent {
  if (choice === "combined")
    return {
      text: restored.text + (original.text ? "\n" + original.text : ""),
      reply: restored.reply ?? original.reply,
    };
  return choice === "restored" ? restored : original;
}

export function useQueueControl(thread: string | undefined, data: ThreadResponse) {
  const { project } = useWorkspace();
  const { values, setValues, sends } = useContext(DraftContext)!;
  const cache = useQueryClient();
  const say = useStatus();
  const key = draftKey(thread);
  const id = thread ?? "coord";
  const update = (apply: (draft: Draft) => Draft) =>
    setValues((previous) => ({ ...previous, [key]: apply(previous[key] ?? emptyDraft) }));

  function restore(text: string, replyTo: number | null) {
    const source = data.events.find((event) => event.seq === replyTo);
    const label = replyTo && (data.replySources?.[replyTo]?.label ?? source?.text);
    const restored = {
      text,
      reply: replyTo ? { seq: replyTo, label: String(label ?? "") } : undefined,
    };
    update((draft) => {
      const original = { text: draft.text, reply: draft.reply };
      const recovery: Recovery = { restored, original, choice: "combined" };
      return {
        ...draft,
        ...recoveryContent(recovery),
        recovery: original.text || original.reply ? recovery : undefined,
      };
    });
  }

  async function change(seq: number, action: QueueAction) {
    if (sends.active.has(key)) return;
    sends.active.add(key);
    update((draft) => ({ ...draft, queueAction: { seq, action } }));
    const path = threadBase(project, id) + "/messages/" + seq;
    try {
      const result = await api<QueueChangeResponse>(path + "/" + action, {});
      updateQueue(cache, project, [result.message], result.operationSeq);
      if (result.draft) {
        restore(result.draft.text, result.draft.replyTo);
        say("");
      } else say("割り込みに変更しました", "ok");
    } catch (error) {
      try {
        const { message } = await api<{ message: QueueMessage }>(path);
        updateQueue(cache, project, [message]);
        if (
          action === "withdraw" &&
          message.deliveryState === "withdrawn" &&
          !(error instanceof HttpError && error.status < 500)
        ) {
          restore(
            String(message.text ?? ""),
            typeof message.replyTo === "number" ? message.replyTo : null,
          );
          say("取り下げを確認し、投稿を編集欄に戻しました", "ok");
        } else {
          const state = {
            delivering: "配達が始まっています",
            delivered: "配達済みです",
            redelivering: "再配達中です",
            refused: "配達が見送られました",
            withdrawn: "取り下げ済みです",
            queued: message.interrupt ? "割り込みの届け待ちです" : "届け待ちです",
          }[message.deliveryState];
          say("投稿の状態を確認しました。" + state, "info");
        }
      } catch {
        try {
          await cache.invalidateQueries(
            { queryKey: [...projectKey(project), "thread", id] },
            { throwOnError: true },
          );
          say("応答を確認できなかったため、会話を再取得しました", "error");
        } catch (refreshError) {
          say("投稿の状態を確認できませんでした　" + errorText(refreshError), "error");
        }
      }
    } finally {
      sends.active.delete(key);
      update((draft) => ({ ...draft, queueAction: undefined }));
      void cache.invalidateQueries({ queryKey: projectKey(project) });
    }
  }
  return { pending: values[key]?.queueAction, busy: sends.active.has(key), change };
}

export function Composer({
  children,
  thread,
  follow,
  view,
  diagnostic,
}: {
  children?: ReactNode;
  thread?: string;
  view: ThreadView;
  diagnostic: DeliveryDiagnostic;
  follow: { current: boolean };
}) {
  const { project, threadSwitching, archived } = useWorkspace();
  const { locked, label } = useThreadOperation(view.thread);
  const state = useContext(DraftContext)!;
  const recipient = thread ? "スレッド" : "調整役";
  const key = draftKey(thread);
  const draft = state.values[key] ?? emptyDraft;
  const [interruptMode, setInterruptMode] = useState(false);
  const canInterrupt = !thread && diagnostic.block?.action === "interrupt_coord";
  const resuming = !!thread && view.state === "failed";
  const interrupting = interruptMode && canInterrupt;
  const switching = thread !== undefined && threadSwitching;
  const update = (change: (value: Draft) => Draft) =>
    state.setValues((previous) => ({ ...previous, [key]: change(previous[key] ?? emptyDraft) }));
  const box = useRef<HTMLTextAreaElement>(null);
  const cache = useQueryClient();
  const say = useStatus();
  const [, submit, pending] = useActionState(async (_: null, form: FormData) => {
    if (archived || locked || switching || state.sends.active.has(key)) return null;
    const preset = form.has("preset");
    const original = String(form.get("text") ?? "");
    const text = original.trim();
    if (!text) {
      say("内容を入力してください", "error");
      box.current?.focus();
      return null;
    }
    state.sends.active.add(key);
    const message = { attempt: ++state.sends.next, text };
    follow.current = true;
    state.showSending({ key, message, preset });
    let seq: number;
    try {
      const result = await api<{ seq: number }>(
        thread ? `${threadBase(project, thread)}/send` : `${projectBase(project)}/say`,
        {
          text,
          ...(!preset && draft.reply && { replyTo: draft.reply.seq }),
          ...(canInterrupt &&
            (form.get("interrupt") || (!preset && interrupting)) && { interrupt: true }),
        },
      );
      seq = result.seq;
    } catch (error) {
      update((value) => ({
        ...value,
        ...(!preset && { text: original }),
        settledAttempt: message.attempt,
      }));
      const detail = errorText(error);
      say(
        resuming
          ? "スレッドを再開できませんでした。" + detail.replace(/^Thread is failed: /, "")
          : "送れなかった　" + detail,
        "error",
      );
      return null;
    } finally {
      state.sends.active.delete(key);
    }
    update((value) => ({
      ...value,
      ...(!preset && { text: "", reply: undefined, recovery: undefined }),
      settledAttempt: message.attempt,
      awaiting: [...value.awaiting, { ...message, seq }],
    }));
    if (!preset) setInterruptMode(false);
    say(`記録しました（${recipient}へ配達待ち）`, "ok");
    void cache.invalidateQueries({ queryKey: projectKey(project) });
    return null;
  }, null);
  const busy = draft.sending !== undefined || (pending && state.sends.active.has(key));
  const disabled = busy || switching || archived || locked;
  const banner = (!label || diagnostic.block?.action === "unlock_ssh") && (
    <DeliveryStatusBanner
      view={view}
      diagnostic={diagnostic}
      controls={{
        disabled: disabled || !!draft.queueAction,
        focus(interrupt = false) {
          setInterruptMode(interrupt);
          box.current?.focus();
          if (interrupt) say("割り込みたい内容を入力して送ってください");
        },
        send(text, interrupt = false) {
          if (disabled || state.sends.active.has(key)) return;
          const data = new FormData();
          data.set("text", text);
          data.set("preset", "yes");
          if (interrupt) data.set("interrupt", "yes");
          startTransition(() => submit(data));
        },
      }}
    />
  );
  if (thread && !canSendToThread(view, diagnostic.block)) return banner;
  return (
    <>
      {banner}
      {children}
      <div className="pane-foot">
        <form
          className="composer"
          aria-label={recipient + "への送信"}
          action={submit}
          onSubmit={(event) => {
            if (disabled || state.sends.active.has(key)) event.preventDefault();
          }}
        >
          {draft.reply && (
            <div className="reply-preview">
              <div className="flex items-center gap-1.5 min-w-0 flex-1">
                <CornerUpLeft
                  className="size-3.5 shrink-0 text-[var(--accent-fg)]"
                  aria-hidden="true"
                />
                <span className="font-semibold text-xs text-[var(--accent-fg)] shrink-0">
                  返信元 #{draft.reply.seq}
                </span>
                <span className="truncate text-xs text-[var(--fg-secondary)]">
                  {draft.reply.label}
                </span>
              </div>
              <button
                type="button"
                disabled={disabled}
                aria-label="返信を解除"
                onClick={() =>
                  update((value) => ({ ...value, reply: undefined, recovery: undefined }))
                }
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-[var(--muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg)] min-h-6 shrink-0 cursor-pointer"
              >
                <X className="size-3.5" aria-hidden="true" />
                <span>返信を解除</span>
              </button>
            </div>
          )}
          {draft.recovery && (
            <div className="draft-choices" role="group" aria-label="編集欄に残す本文">
              {(
                [
                  ["restored", "取り戻した文だけ"],
                  ["original", "元の下書きだけ"],
                  ["combined", "連結のまま"],
                ] as const
              ).map(([choice, choiceLabel]) => (
                <Button
                  key={choice}
                  size="xs"
                  disabled={disabled}
                  variant={draft.recovery?.choice === choice ? "tealSoft" : "subtle"}
                  aria-pressed={draft.recovery?.choice === choice}
                  onClick={() =>
                    update((value) => {
                      if (!value.recovery) return value;
                      const recovery = { ...value.recovery, choice };
                      return { ...value, ...recoveryContent(recovery), recovery };
                    })
                  }
                >
                  {choiceLabel}
                </Button>
              ))}
            </div>
          )}
          <textarea
            data-archived={archived || undefined}
            ref={box}
            name="text"
            rows={2}
            value={draft.text}
            disabled={disabled}
            aria-label={recipient + "への発言"}
            placeholder={
              resuming
                ? "再開するための指示を入力…"
                : thread
                  ? "このスレッドに指示する…"
                  : "調整役に頼む…"
            }
            onChange={(e) => {
              const text = e.target.value;
              update((value) => ({ ...value, text, recovery: undefined }));
            }}
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && (e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <div className="composer-actions">
            <Button
              variant="primary"
              size="sm"
              type="submit"
              title="Ctrl+Enter / Cmd+Enter"
              disabled={disabled || !!draft.queueAction}
              pending={busy ? "送信中…" : undefined}
            >
              <Send className="size-3.5" aria-hidden="true" />
              {interrupting ? "割り込んで送る" : recipient + "に送る"}
            </Button>
            {canInterrupt && draft.text.trim() && !interrupting && (
              <Button
                variant="tealSoft"
                size="sm"
                name="interrupt"
                value="yes"
                disabled={disabled || !!draft.queueAction}
                type="submit"
              >
                割り込んで送る
              </Button>
            )}
            {interrupting && (
              <Button size="sm" disabled={disabled} onClick={() => setInterruptMode(false)}>
                通常の送信に戻す
              </Button>
            )}
          </div>
        </form>
      </div>
    </>
  );
}
