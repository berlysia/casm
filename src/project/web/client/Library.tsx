// The memory and shelf drawer: a modal panel from the right with a list and a reader side by
// side. What is open lives in the URL (?library=memory|shelf&item=...), so a link can point at it.
import { useNavigate, useSearch } from "@tanstack/react-router";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, BookOpen, ExternalLink, FolderOpen, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  errorText,
  hubPolling,
  inboxQuery,
  memoryQuery,
  projectKey,
  shelfQuery,
} from "./data.ts";
import type { MemoryTopic } from "../types.ts";
import { MemoryManager } from "./MemoryManager.tsx";
import { projectBase } from "./model/routes.ts";
import { SanitizedContent } from "./SanitizedContent.tsx";
import { AsyncButton, Button } from "./ui/index.tsx";
import { useWorkspace } from "./workspace-context.ts";

export type LibraryKind = "memory" | "shelf";
export type LibrarySearch = { library?: LibraryKind; item?: string };

export function validateLibrarySearch(search: Record<string, unknown>): LibrarySearch {
  const library =
    search.library === "memory" || search.library === "shelf" ? search.library : undefined;
  const item = library && typeof search.item === "string" && search.item ? search.item : undefined;
  return { ...(library && { library }), ...(item && { item }) };
}

export function useLibrary() {
  const { project } = useWorkspace();
  const cache = useQueryClient();
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as LibrarySearch;
  const open = async (library: LibraryKind | undefined, item?: string) => {
    const navigation = navigate({
      to: ".",
      search: (prev: LibrarySearch): LibrarySearch => {
        const { library: _library, item: _item, ...rest } = prev;
        return { ...rest, ...(library && { library }), ...(library && item && { item }) };
      },
    });
    const content = !library
      ? undefined
      : item && !(library === "shelf" && IMAGE.test(item))
        ? cache.ensureQueryData(libraryContent(project, library, item))
        : library === "memory"
          ? cache.ensureQueryData(memoryQuery(project))
          : cache.ensureQueryData(shelfQuery(project));
    // The list and reader render their own errors from these queries.
    await Promise.all([navigation, content?.catch(() => undefined)]);
  };
  return { kind: search.library, item: search.item, open };
}

export const IMAGE = /\.(png|jpe?g|webp|gif)$/i;
const loading = (error: unknown) => (
  <p className="muted small">{error ? "読めなかった　" + errorText(error) : "読み込み中…"}</p>
);
export const shelfUrl = (project: string, path: string) =>
  `${projectBase(project)}/shelf/${path.split("/").map(encodeURIComponent).join("/")}`;
const contentUrl = (project: string, kind: LibraryKind, item: string) =>
  kind === "memory"
    ? `${projectBase(project)}/memory/${encodeURIComponent(item)}`
    : `${projectBase(project)}/files/${item.split("/").map(encodeURIComponent).join("/")}`;

export function libraryContent(project: string, kind: LibraryKind, item: string) {
  return queryOptions({
    queryKey: [...projectKey(project), kind === "memory" ? "memory" : "files", item],
    queryFn: ({ signal }) =>
      api<
        Partial<MemoryTopic> & {
          text?: string | null;
          bytes?: number;
          truncated?: boolean;
          binary?: boolean;
        }
      >(contentUrl(project, kind, item), undefined, signal),
  });
}

function when(at: string | null): string {
  if (!at) return "";
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function useLibraryCounts() {
  const { project, hubDown } = useWorkspace();
  const polling = hubPolling(hubDown);
  const memory = useQuery({ ...memoryQuery(project), ...polling });
  const shelf = useQuery({ ...shelfQuery(project), ...polling });
  return { memory, shelf };
}

function Reader({ kind, item, back }: { kind: LibraryKind; item: string; back: () => void }) {
  const { project } = useWorkspace();
  const { open } = useLibrary();
  const image = kind === "shelf" && IMAGE.test(item);
  const content = useQuery({
    ...libraryContent(project, kind, item),
    enabled: !image,
  });
  const name = kind === "shelf" ? item.split("/").slice(1).join("/") : item;
  return (
    <>
      <div className="library-reader-head">
        <Button variant="ghost" size="sm" className="min-[760px]:hidden" onClick={back}>
          <ArrowLeft className="size-4" aria-hidden="true" />
          <span>一覧へ</span>
        </Button>
        <h3 className="library-reader-title">{name}</h3>
        {kind === "shelf" && (image || content.data?.binary) && (
          <a
            className="library-raw small"
            href={shelfUrl(project, item)}
            target="_blank"
            rel="noopener noreferrer"
          >
            <span>原寸で開く</span>
            <ExternalLink className="size-3" aria-hidden="true" />
          </a>
        )}
      </div>
      <div className="library-reader-body">
        {image ? (
          <a href={shelfUrl(project, item)} target="_blank" rel="noopener noreferrer">
            <img className="library-image" src={shelfUrl(project, item)} alt={name} />
          </a>
        ) : !content.data ? (
          loading(content.error)
        ) : kind === "memory" ? (
          <MemoryManager
            key={content.data.version}
            topic={item}
            data={content.data}
            openTopic={(slug) => open("memory", slug)}
            close={() => open(undefined)}
          />
        ) : content.data.binary ? (
          <p className="muted small m-0">
            バイナリファイル（{size(content.data.bytes ?? 0)}）は、ここでは表示しません。
          </p>
        ) : /\.md$/i.test(item) ? (
          <SanitizedContent
            className="library-markdown"
            text={content.data.text ?? ""}
            limit={Infinity}
          />
        ) : (
          <pre className="library-text">{content.data.text}</pre>
        )}
        {content.data?.truncated && <p className="muted small">先頭部分のみ表示</p>}
      </div>
    </>
  );
}

export function Library() {
  const { project } = useWorkspace();
  const { kind, item, open } = useLibrary();
  const dialog = useRef<HTMLDialogElement>(null);
  const [filter, setFilter] = useState("");
  const { memory, shelf } = useLibraryCounts();
  const inbox = useQuery(inboxQuery(project));
  const titles = useMemo(() => {
    const map = new Map<string, string>([["human", "あなた"]]);
    for (const t of inbox.data?.threads ?? []) map.set(t.thread, t.title || t.thread);
    return map;
  }, [inbox.data]);

  useEffect(() => {
    const node = dialog.current!;
    if (kind && !node.open) {
      node.showModal();
      node.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    } else if (!kind && node.open) node.close();
  }, [kind]);

  const files = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return (shelf.data?.files ?? [])
      .filter((f) => !needle || f.path.toLowerCase().includes(needle))
      .toSorted((a, b) => (b.at ?? "").localeCompare(a.at ?? "") || a.path.localeCompare(b.path));
  }, [shelf.data, filter]);
  const topics = memory.data?.topics ?? [];
  const tabs = [
    { id: "memory", label: "記憶", glyph: BookOpen, count: memory.data?.topics.length },
    { id: "shelf", label: "棚", glyph: FolderOpen, count: shelf.data?.files.length },
  ] as const;

  return (
    <dialog
      ref={dialog}
      className="library"
      aria-label="記憶と棚"
      onClose={() => kind && open(undefined)}
      onClick={(event) => {
        // A click on the backdrop lands on the dialog element itself.
        if (event.target === event.currentTarget) event.currentTarget.close();
      }}
    >
      <div className="library-panel">
        <div className="library-head">
          <div className="segmented" role="tablist" aria-label="記憶と棚">
            {tabs.map((t) => (
              <AsyncButton
                key={t.id}
                variant={null}
                size={null}
                role="tab"
                aria-selected={kind === t.id}
                className={`seg-btn${kind === t.id ? " is-active" : ""}`}
                onClick={() => open(t.id)}
              >
                <t.glyph className="size-3.5" aria-hidden="true" />
                <span>{t.label}</span>
                {t.count != null && <span className="muted">{t.count}</span>}
              </AsyncButton>
            ))}
          </div>
          <Button variant="secondary" size="sm" onClick={() => dialog.current?.close()}>
            <X className="size-3.5" aria-hidden="true" />
            <span>閉じる</span>
          </Button>
        </div>
        {kind && (
          <div className={`library-body${item ? " has-item" : ""}`}>
            <nav
              className="library-list"
              aria-label={kind === "memory" ? "記憶の一覧" : "棚の一覧"}
            >
              {kind === "shelf" && (
                <label className="library-filter">
                  <span className="sr-only">パスで絞り込む</span>
                  <input
                    type="search"
                    placeholder="パスで絞り込む"
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                  />
                </label>
              )}
              {kind === "memory" ? (
                !memory.data ? (
                  loading(memory.error)
                ) : topics.length === 0 ? (
                  <p className="muted small m-0">まだ記録された記憶はありません。</p>
                ) : (
                  <ul className="library-items">
                    {topics.map((t) => (
                      <li key={t.topic}>
                        <AsyncButton
                          variant={null}
                          size={null}
                          className="library-item"
                          aria-current={item === t.topic || undefined}
                          onClick={() => open("memory", t.topic)}
                        >
                          <span className="library-item-name">{t.topic}</span>
                          {t.description && t.description !== t.topic && (
                            <span className="library-item-desc memory-description">
                              {t.description}
                            </span>
                          )}
                          {t.at && <span className="library-item-meta">{when(t.at)} 更新</span>}
                        </AsyncButton>
                      </li>
                    ))}
                  </ul>
                )
              ) : !shelf.data ? (
                loading(shelf.error)
              ) : files.length === 0 ? (
                <p className="muted small m-0">
                  {filter ? "一致するファイルはありません。" : "棚にファイルはありません。"}
                </p>
              ) : (
                <ul className="library-items">
                  {files.map((f) => (
                    <li key={f.path}>
                      <AsyncButton
                        variant={null}
                        size={null}
                        className="library-item"
                        aria-current={item === f.path || undefined}
                        onClick={() => open("shelf", f.path)}
                      >
                        <span className="library-item-name library-path">
                          {f.path.split("/").slice(1).join("/")}
                        </span>
                        <span className="library-item-meta">
                          {[titles.get(f.thread) ?? f.thread, size(f.bytes), when(f.at)]
                            .filter(Boolean)
                            .join("　")}
                        </span>
                      </AsyncButton>
                    </li>
                  ))}
                </ul>
              )}
            </nav>
            <section className="library-reader" aria-label="本文">
              {item ? (
                <Reader key={kind + item} kind={kind} item={item} back={() => open(kind)} />
              ) : (
                <p className="muted small library-empty">左の一覧から選ぶ</p>
              )}
            </section>
          </div>
        )}
      </div>
    </dialog>
  );
}
