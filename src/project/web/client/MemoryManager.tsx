import { useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { MemoryTopic } from "../types.ts";
import { actionError, api, memoryQuery, projectKey, sign } from "./data.ts";
import { projectBase } from "./model/routes.ts";
import { SanitizedContent } from "./SanitizedContent.tsx";
import { Button } from "./ui/index.tsx";
import { useWorkspace } from "./workspace-context.ts";

export function MemoryManager({
  topic,
  data,
  openTopic,
  close,
}: {
  topic: string;
  data: Partial<MemoryTopic>;
  openTopic: (topic?: string) => Promise<void>;
  close: () => Promise<void>;
}) {
  const { project, archived, jumpCard, signing, setSigning, passkey } = useWorkspace();
  const cache = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const count = data.proposals?.length ?? 0;
  const path = `${projectBase(project)}/memory/${encodeURIComponent(topic)}/delete`;
  async function remove() {
    if (archived || passkey.current || !data.version || topic !== data.topic) return;
    const controller = new AbortController();
    passkey.current = active.current = controller;
    setSigning(true);
    setBusy(true);
    setError("");
    try {
      const credential = await sign(
        path + "-challenge",
        { version: data.version },
        controller.signal,
      );
      controller.signal.throwIfAborted();
      await api(path, { credential });
      const list = memoryQuery(project);
      await cache.cancelQueries({ queryKey: list.queryKey });
      cache.setQueryData(
        list.queryKey,
        (old) => old && { topics: old.topics.filter((t) => t.topic !== topic) },
      );
      if (!controller.signal.aborted) await openTopic();
      cache.removeQueries({ queryKey: [...list.queryKey, topic], type: "inactive" });
      void cache.invalidateQueries({ queryKey: projectKey(project) });
    } catch (e) {
      setError(actionError("削除できませんでした。", e));
      void cache.invalidateQueries({ queryKey: memoryQuery(project).queryKey });
    } finally {
      active.current = passkey.current = null;
      setBusy(false);
      setSigning(false);
    }
  }

  return (
    <>
      <div className="memory-management small">
        <div className="memory-actions">
          <span className="muted">
            {new TextEncoder().encode(data.body).length} B ・ 未反映の提案 {count} 件
          </span>
          {data.cards?.map((card, i) => (
            <Button
              key={card}
              variant="secondary"
              size="sm"
              onClick={async () => {
                await close();
                jumpCard(card);
              }}
            >
              提案を確認{(data.cards?.length ?? 0) > 1 ? ` ${i + 1}` : ""}
            </Button>
          ))}
          {archived ? (
            <span>アーカイブ中は閲覧のみ</span>
          ) : (
            !confirm && (
              <Button
                className="ml-auto"
                size="sm"
                variant="dangerSoft"
                disabled={signing || !data.version || data.topic !== topic}
                onClick={() => setConfirm(true)}
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
                削除
              </Button>
            )
          )}
        </div>
        {!archived && confirm && (
          <div className="memory-confirm" role="group" aria-label="削除の確認">
            <strong>「{topic}」を削除しますか？</strong>
            <span>
              本文と索引の項目を削除します。{count > 0 && `未反映の提案 ${count} 件も却下します。`}
              この操作は取り消せません。
            </span>
            <div className="memory-actions">
              <Button
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => {
                  setConfirm(false);
                  setError("");
                }}
              >
                キャンセル
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={signing}
                pending={busy ? "削除中…" : undefined}
                onClick={remove}
              >
                passkey で削除
              </Button>
            </div>
            {error && <span role="alert">{error}</span>}
          </div>
        )}
      </div>
      <SanitizedContent
        className="library-markdown"
        text={data.body ?? ""}
        openTopic={openTopic}
        limit={Infinity}
      />
    </>
  );
}
