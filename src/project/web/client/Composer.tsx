import {
  createContext,
  useContext,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, errorText, projectKey, threadBase } from "./data.ts";
import { projectBase } from "./model/routes.ts";
import { useStatus } from "./Shell.tsx";
import { useWorkspace } from "./workspace-context.ts";

type Draft = { text: string; busy: boolean };
type Drafts = Record<string, Draft>;
const DraftContext = createContext<{
  values: Drafts;
  setValues: Dispatch<SetStateAction<Drafts>>;
} | null>(null);

// Keep unsent text and pending sends with their recipient when a pane unmounts.
export function DraftProvider({ children }: { children: ReactNode }) {
  const [values, setValues] = useState<Drafts>({});
  return <DraftContext.Provider value={{ values, setValues }}>{children}</DraftContext.Provider>;
}

export function Composer({ thread, follow }: { thread?: string; follow: { current: boolean } }) {
  const { project, threadSwitching } = useWorkspace();
  const state = useContext(DraftContext)!;
  const recipient = thread ? "スレッド" : "調整役";
  const key = thread ? `thread/${thread}` : "coord";
  const draft = state.values[key] ?? { text: "", busy: false };
  const { busy } = draft;
  const disabled = busy || (thread !== undefined && threadSwitching);
  const update = (patch: Partial<Draft>) =>
    state.setValues((previous) => ({
      ...previous,
      [key]: { ...(previous[key] ?? draft), ...patch },
    }));
  const box = useRef<HTMLTextAreaElement>(null);
  const cache = useQueryClient();
  const say = useStatus();
  async function submit() {
    const text = draft.text.trim();
    if (disabled) return;
    if (!text) {
      say("内容を入力してください", "error");
      box.current?.focus();
      return;
    }
    update({ busy: true });
    try {
      await api(thread ? `${threadBase(project, thread)}/send` : `${projectBase(project)}/say`, {
        text,
      });
      update({ text: "" });
      say(`${recipient}に送りました`, "ok");
      follow.current = true;
      await cache.invalidateQueries({ queryKey: projectKey(project) });
    } catch (error) {
      say(`送れなかった　${errorText(error)}`, "error");
    } finally {
      update({ busy: false });
    }
  }
  return (
    <div className="pane-foot">
      <div className="composer">
        <textarea
          ref={box}
          rows={2}
          value={draft.text}
          disabled={disabled}
          aria-label={recipient + "への発言"}
          placeholder={thread ? "このスレッドに指示する…" : "調整役に頼む…"}
          onChange={(e) => update({ text: e.target.value })}
          onKeyDown={(e) => {
            if (!e.nativeEvent.isComposing && (e.ctrlKey || e.metaKey) && e.key === "Enter") {
              e.preventDefault();
              void submit();
            }
          }}
        />
        <div className="composer-actions">
          <span className="muted small composer-hint">Ctrl+Enter / Cmd+Enter で送信</span>
          <button type="button" disabled={disabled} className="btn-primary" onClick={submit}>
            {busy ? "送信中…" : recipient + "に送る"}
          </button>
        </div>
      </div>
    </div>
  );
}
