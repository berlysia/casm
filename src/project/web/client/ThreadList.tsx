import { diagnosticFor, needsAction, shortReason } from "./model/diagnostics.ts";
import { BookOpen, FolderOpen, ListTree } from "lucide-react";
import { Badge, Button } from "./ui/index.tsx";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { STATE_LABELS } from "../../thread-state.ts";
import type { ThreadView } from "../../types.ts";
import { StateBadge } from "./Chat.tsx";
import { AgentModel } from "./Models.tsx";
import { SanitizedContent } from "./SanitizedContent.tsx";
import { api, projectKey, errorText, hubPolling, memoryQuery, shelfQuery } from "./data.ts";
import { openCardsOf } from "./model/cards.ts";
import { projectBase, threadHash } from "./model/routes.ts";
import { ATTENTION_STATES, stateLabel } from "./model/status.ts";
import { clip } from "./model/text.ts";
import { useWorkspace } from "./workspace-context.ts";

const loading = (error: unknown) => (
  <p className="muted small">{error ? "読めなかった　" + errorText(error) : "読み込み中…"}</p>
);

function Drawers() {
  const { project, hubDown } = useWorkspace();
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [shelfOpen, setShelfOpen] = useState(false);
  const [slug, setSlug] = useState("");
  const [path, setPath] = useState("");
  const topic = useQuery({
    queryKey: [...projectKey(project), "memory", slug],
    queryFn: ({ signal }) =>
      api<{ body: string }>(
        `${projectBase(project)}/memory/${encodeURIComponent(slug)}`,
        undefined,
        signal,
      ),
    enabled: memoryOpen && !!slug,
  });
  const file = useQuery({
    queryKey: [...projectKey(project), "files", path],
    queryFn: ({ signal }) =>
      api<{ text: string | null; bytes: number; truncated: boolean; binary: boolean }>(
        `${projectBase(project)}/files/${path.split("/").map(encodeURIComponent).join("/")}`,
        undefined,
        signal,
      ),
    enabled: shelfOpen && !!path,
  });
  const polling = hubPolling(hubDown);
  const memory = useQuery({ ...memoryQuery(project), enabled: memoryOpen, ...polling });
  const shelf = useQuery({ ...shelfQuery(project), enabled: shelfOpen, ...polling });

  return (
    <div className="list-extras">
      <h3 className="list-extras-title">記憶と棚</h3>
      <details className="drawer" onToggle={(e) => setMemoryOpen(e.currentTarget.open)}>
        <summary>
          <BookOpen
            className="size-3.5 inline mr-1.5 align-text-bottom text-[var(--muted)]"
            aria-hidden="true"
          />
          <span>プロジェクトの記憶</span>
        </summary>
        <div className="drawer-body">
          {memoryOpen &&
            (memory.data ? (
              <>
                {memory.data.index?.trim() && (
                  <SanitizedContent
                    className="drawer-markdown"
                    text={memory.data.index}
                    openTopic={setSlug}
                    limit={Infinity}
                  />
                )}
                {slug &&
                  (topic.data ? (
                    <section className="mt-2 pt-2 border-t border-[var(--border)]">
                      <h4 className="text-xs font-bold mb-1">{slug}</h4>
                      <SanitizedContent
                        className="drawer-markdown"
                        text={topic.data.body}
                        openTopic={setSlug}
                        limit={Infinity}
                      />
                    </section>
                  ) : (
                    loading(topic.error)
                  ))}
                {memory.data.topics.length > 0 && (
                  <div className="mt-2 pt-2 border-t border-[var(--border)]">
                    <div className="muted small">トピック（{memory.data.topics.length} 件）</div>
                    <ul className="chip-list">
                      {memory.data.topics.map((t) => (
                        <li key={t}>
                          <Button
                            variant={slug === t ? "primary" : "secondary"}
                            size="xs"
                            onClick={() => setSlug(t)}
                          >
                            {t}
                          </Button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {!memory.data.index?.trim() && memory.data.topics.length === 0 && (
                  <p className="muted small m-0">まだ記録された記憶はありません。</p>
                )}
              </>
            ) : (
              loading(memory.error)
            ))}
        </div>
      </details>
      <details className="drawer" onToggle={(e) => setShelfOpen(e.currentTarget.open)}>
        <summary>
          <FolderOpen
            className="size-3.5 inline mr-1.5 align-text-bottom text-[var(--muted)]"
            aria-hidden="true"
          />
          <span>棚のファイル</span>
        </summary>
        <div className="drawer-body">
          {shelfOpen &&
            (shelf.data ? (
              shelf.data.files.length > 0 ? (
                <ul className="file-list">
                  {shelf.data.files.map((filePath) => (
                    <li key={filePath}>
                      <Button
                        variant={path === filePath ? "primary" : "secondary"}
                        size="xs"
                        className="w-full justify-start text-left font-mono break-all"
                        onClick={() => setPath(filePath)}
                      >
                        {filePath}
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted small m-0">棚にファイルはありません。</p>
              )
            ) : (
              loading(shelf.error)
            ))}
          {shelfOpen &&
            path &&
            (file.data ? (
              <section className="mt-2.5 pt-2 border-t border-[var(--border)]">
                <h4 className="text-xs font-mono font-bold mb-1 break-all">{path}</h4>
                {file.data.binary ? (
                  <p className="muted small m-0">バイナリファイル（{file.data.bytes} bytes）</p>
                ) : /\.md$/i.test(path) ? (
                  <SanitizedContent
                    text={file.data.text ?? ""}
                    className="drawer-markdown"
                    limit={Infinity}
                  />
                ) : (
                  <pre>{file.data.text}</pre>
                )}
                {file.data.truncated && <p className="muted small">先頭部分のみ表示</p>}
              </section>
            ) : (
              loading(file.error)
            ))}
        </div>
      </details>
    </div>
  );
}

function ThreadRow({ t }: { t: ThreadView }) {
  const { project, inbox, diagnostics, requestedThread, openThread } = useWorkspace();
  const cards = openCardsOf(t).length;
  const { block, verifyState, undelivered } = diagnosticFor(project, inbox, t, diagnostics);
  const hint =
    block?.kind === "waiting_after"
      ? "依存待ち　" +
        block.dependencies.map((d) => `${d.title || d.thread}（${stateLabel(d.state)}）`).join("、")
      : block
        ? shortReason(block)
        : "";
  const selected = requestedThread === t.thread;
  return (
    <li>
      <a
        href={threadHash(project, t.thread)}
        onClick={(event) => {
          if (
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.altKey ||
            event.shiftKey
          )
            return;
          event.preventDefault();
          openThread(t.thread);
        }}
        aria-current={selected || undefined}
        className={`thread-row${selected ? " is-selected" : ""}${ATTENTION_STATES.has(t.state) || needsAction(block, diagnostics) ? " needs-you" : ""}`}
      >
        <div className="thread-row-head">
          <span className="thread-row-title">{t.title || t.thread}</span>
          {cards > 0 && <span className="badge badge-alert">質問 {cards}</span>}
        </div>
        <div className="thread-row-meta">
          <span>{t.thread}</span>
          <AgentModel agent={t.agent} model={t.model} effort={t.effort} className="" />
          {t.delivery && (
            <Badge tone="amber" className="whitespace-nowrap">
              {t.delivery.label}
            </Badge>
          )}
          {t.tainted && <span className="badge badge-tainted">外を読んだ</span>}
        </div>
        {(t.state === "failed" || t.state === "paused") && t.reason && (
          <div className="thread-row-reason">理由　{clip(t.reason, 90)}</div>
        )}
        {(hint || undelivered.total > 0 || verifyState === "running") && (
          <div className="thread-row-hint" data-human={!!needsAction(block, diagnostics)}>
            {[
              undelivered.total > 0 && `届け待ち ${undelivered.total} 件`,
              hint,
              verifyState === "running" && block?.kind !== "verify_running" && "verify 実行中",
            ]
              .filter(Boolean)
              .join(" · ")}
          </div>
        )}
        {t.lastPost && (
          <div className="thread-row-preview">{clip(t.lastPost.replace(/\s+/g, " "), 90)}</div>
        )}
      </a>
    </li>
  );
}

export function ThreadList({ threads }: { threads: ThreadView[] }) {
  const groups = new Map<string, ThreadView[]>();
  for (const t of threads) {
    const key = Object.hasOwn(STATE_LABELS, t.state) ? t.state : "other";
    const group = groups.get(key);
    if (group) group.push(t);
    else groups.set(key, [t]);
  }
  const active = threads.some((t) => t.state !== "done");
  return (
    <section className="pane pane-list" aria-label="スレッド一覧">
      <div className="pane-head">
        <h2 className="pane-title">
          <ListTree aria-hidden="true" className="size-4" />
          スレッド
        </h2>
        <span className="muted small">{threads.length} 件</span>
      </div>
      <div className="pane-scroll">
        <div className="thread-groups">
          {Array.from(groups, ([state, group]) => {
            const heading = (
              <div className="group-head">
                {state === "other" ? (
                  <span className="badge">その他</span>
                ) : (
                  <StateBadge state={state} />
                )}
                <span className="group-count">{group.length} 件</span>
              </div>
            );
            const list = (
              <ul className="thread-list">
                {group.map((t) => (
                  <ThreadRow key={t.thread} t={t} />
                ))}
              </ul>
            );
            return active && state === "done" ? (
              <details key={state} className="group group-done">
                <summary>{heading}</summary>
                {list}
              </details>
            ) : (
              <div
                key={state}
                className={ATTENTION_STATES.has(state) ? "group group-attention" : "group"}
              >
                {heading}
                {list}
              </div>
            );
          })}
        </div>
        <Drawers />
      </div>
    </section>
  );
}
