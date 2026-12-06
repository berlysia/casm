import {
  createContext,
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
import { api, errorText, projectKey, threadBase } from "./data.ts";
import { projectBase } from "./model/routes.ts";
import type { ConversationItem } from "./model/timeline.ts";
import { useStatus } from "./Shell.tsx";
import { useWorkspace } from "./workspace-context.ts";

type Outgoing = { attempt: number; text: string };
type Receipt = Outgoing & { seq: number };
type Draft = {
  text: string;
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
  showSending: (update: { key: string; message: Outgoing }) => void;
  sends: { next: number; active: Set<string> };
} | null>(null);

// Keep unsent text and pending sends with their recipient when a pane unmounts.
export function DraftProvider({ children }: { children: ReactNode }) {
  const [drafts, setValues] = useState<Drafts>({});
  const sends = useRef({ next: 0, active: new Set<string>() }).current;
  const [values, showSending] = useOptimistic(drafts, (current, { key, message }) => {
    const draft = current[key] ?? emptyDraft;
    // Other pending form actions can keep this optimistic update alive after this send settles.
    if (message.attempt <= draft.settledAttempt) return current;
    return { ...current, [key]: { ...draft, text: "", sending: message } };
  });
  return (
    <DraftContext.Provider value={{ values, setValues, showSending, sends }}>
      {children}
    </DraftContext.Provider>
  );
}

export function useOutgoingMessages(thread: string | undefined, items: ConversationItem[]) {
  const { values, setValues } = useContext(DraftContext)!;
  const key = draftKey(thread);
  const { awaiting, sending } = values[key] ?? emptyDraft;
  const recorded = useMemo(
    () =>
      new Set(
        awaiting
          .filter(({ seq }) => items.some((item) => item.kind === "message" && item.seq === seq))
          .map(({ seq }) => seq),
      ),
    [awaiting, items],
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

export function Composer({ thread, follow }: { thread?: string; follow: { current: boolean } }) {
  const { project, threadSwitching } = useWorkspace();
  const state = useContext(DraftContext)!;
  const recipient = thread ? "スレッド" : "調整役";
  const key = draftKey(thread);
  const draft = state.values[key] ?? emptyDraft;
  const switching = thread !== undefined && threadSwitching;
  const update = (change: (value: Draft) => Draft) =>
    state.setValues((previous) => ({ ...previous, [key]: change(previous[key] ?? emptyDraft) }));
  const box = useRef<HTMLTextAreaElement>(null);
  const cache = useQueryClient();
  const say = useStatus();
  const [, submit, pending] = useActionState(async (_: null, form: FormData) => {
    if (switching || state.sends.active.has(key)) return null;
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
    state.showSending({ key, message });
    let seq: number;
    try {
      const result = await api<{ seq: number }>(
        thread ? `${threadBase(project, thread)}/send` : `${projectBase(project)}/say`,
        { text },
      );
      seq = result.seq;
    } catch (error) {
      update((value) => ({ ...value, text: original, settledAttempt: message.attempt }));
      say(`送れなかった　${errorText(error)}`, "error");
      return null;
    } finally {
      state.sends.active.delete(key);
    }
    update((value) => ({
      ...value,
      text: "",
      settledAttempt: message.attempt,
      awaiting: [...value.awaiting, { ...message, seq }],
    }));
    say(`${recipient}に送りました`, "ok");
    void cache.invalidateQueries({ queryKey: projectKey(project) });
    return null;
  }, null);
  const busy = draft.sending !== undefined || (pending && state.sends.active.has(key));
  const disabled = busy || switching;
  return (
    <div className="pane-foot">
      <form
        className="composer"
        aria-label={recipient + "への送信"}
        action={submit}
        onSubmit={(event) => {
          if (disabled || state.sends.active.has(key)) event.preventDefault();
        }}
      >
        <textarea
          ref={box}
          name="text"
          rows={2}
          value={draft.text}
          disabled={disabled}
          aria-label={recipient + "への発言"}
          placeholder={thread ? "このスレッドに指示する…" : "調整役に頼む…"}
          onChange={(e) => {
            const text = e.target.value;
            update((value) => ({ ...value, text }));
          }}
          onKeyDown={(e) => {
            if (!e.nativeEvent.isComposing && (e.ctrlKey || e.metaKey) && e.key === "Enter") {
              e.preventDefault();
              e.currentTarget.form?.requestSubmit();
            }
          }}
        />
        <div className="composer-actions">
          <span className="muted small composer-hint">Ctrl+Enter / Cmd+Enter で送信</span>
          <button type="submit" disabled={disabled} className="btn-primary">
            {busy ? "送信中…" : recipient + "に送る"}
          </button>
        </div>
      </form>
    </div>
  );
}
