// The memory and shelf drawer: a modal panel from the right with a list and a reader side by
// side. What is open lives in the URL (?library=memory|shelf&item=...), so a link can point at it.
// A thread's shelf file opens as slides next to that thread instead of in the reader.
import { useNavigate, useSearch } from "@tanstack/react-router";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, BookOpen, ChevronRight, ExternalLink, FolderOpen, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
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
import { postSeq, projectBase } from "./model/routes.ts";
import { groupShelf, newestFirst, shelfName, shelfOwner, type ShelfGroup } from "./model/shelf.ts";
import { SanitizedContent } from "./SanitizedContent.tsx";
import { ShelfSlides } from "./ShelfSlides.tsx";
import { AsyncButton, Button } from "./ui/index.tsx";
import { useWorkspace } from "./workspace-context.ts";

export type LibraryKind = "memory" | "shelf";
// `seq`: the post a permanent address points at (model/routes.ts postHash).
export type LibrarySearch = { library?: LibraryKind; item?: string; seq?: number };

export function validateLibrarySearch(search: Record<string, unknown>): LibrarySearch {
  const library =
    search.library === "memory" || search.library === "shelf" ? search.library : undefined;
  const item = library && typeof search.item === "string" && search.item ? search.item : undefined;
  const seq = postSeq(search);
  return { ...(library && { library }), ...(item && { item }), ...(seq && { seq }) };
}

export function useLibrary() {
  const { project } = useWorkspace();
  const cache = useQueryClient();
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as LibrarySearch;
  const open = async (library: LibraryKind | undefined, item?: string, replace = false) => {
    const navigation = navigate({
      to: ".",
      replace,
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
  <p className="muted small">{error ? "読み込めませんでした。" + errorText(error) : "読み込み中…"}</p>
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

export function RetiredShot({ commit }: { commit: string }) {
  return (
    <span className="small wrap-anywhere">
      画像は削除済みです。このコミットから再撮影できます　<code title={commit}>{commit.slice(0, 10)}</code>
    </span>
  );
}

function Reader({ kind, item, back }: { kind: LibraryKind; item: string; back: () => void }) {
  const { project } = useWorkspace();
  const { open } = useLibrary();
  const image = kind === "shelf" && IMAGE.test(item);
  const shelf = useQuery({ ...shelfQuery(project), enabled: image });
  const retired = image && shelf.data?.retired?.[item];
  const content = useQuery({
    ...libraryContent(project, kind, item),
    enabled: !image,
  });
  const name = kind === "shelf" ? shelfName(item) : item;
  return (
    <>
      <div className="library-reader-head">
        <Button variant="ghost" size="sm" className="min-[760px]:hidden" onClick={back}>
          <ArrowLeft className="size-4" aria-hidden="true" />
          <span>一覧へ</span>
        </Button>
        <h3 className="library-reader-title">{name}</h3>
        {kind === "shelf" && !retired && (image || content.data?.binary) && (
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
        {retired ? <RetiredShot commit={retired} /> : image ? (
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

function ShelfSection({
  group,
  item,
  expanded,
  toggle,
}: {
  group: ShelfGroup;
  item: string | undefined;
  expanded: boolean;
  toggle: () => void;
}) {
  const { openThread } = useWorkspace();
  const { open } = useLibrary();
  const { thread } = group;
  const body = useId();
  return (
    <li className="library-group">
      <button
        type="button"
        className="library-group-head"
        aria-expanded={expanded}
        aria-controls={body}
        onClick={toggle}
      >
        <ChevronRight className="size-4" aria-hidden="true" />
        <span className="library-group-title">{group.title}</span>
        <span className="library-item-meta">
          {[`${group.files.length} 件`, when(group.files[0]!.at)].filter(Boolean).join("　")}
        </span>
      </button>
      <div id={body} className="library-group-body" hidden={!expanded}>
        {expanded && (
          <>
            {thread && (
              <AsyncButton
                variant="secondary"
                size="xs"
                onClick={async () => {
                  await open(undefined);
                  await openThread(thread, "shelf");
                }}
              >
                <FolderOpen className="size-3" aria-hidden="true" />
                <span>スレッドのファイルを開く</span>
              </AsyncButton>
            )}
            <ul className="library-items">
              {group.files.map((f) => (
                <li key={f.path}>
                  <AsyncButton
                    variant={null}
                    size={null}
                    className="library-item"
                    aria-current={item === f.path || undefined}
                    aria-haspopup={thread ? "dialog" : undefined}
                    onClick={() => open("shelf", f.path)}
                  >
                    <span className="library-item-name library-path">{shelfName(f.path)}</span>
                    <span className="library-item-meta">
                      {[size(f.bytes), when(f.at)].filter(Boolean).join("　")}
                    </span>
                  </AsyncButton>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </li>
  );
}

export function Library() {
  const { project } = useWorkspace();
  const { kind, item, open } = useLibrary();
  const dialog = useRef<HTMLDialogElement>(null);
  const [filter, setFilter] = useState("");
  // Groups whose state differs from the default: project files open, the rest closed, and
  // everything open while a filter narrows the list.
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  const { memory, shelf } = useLibraryCounts();
  const inbox = useQuery(inboxQuery(project));
  const titles = useMemo(() => {
    return new Map((inbox.data?.threads ?? []).map((t) => [t.thread, t.title] as const));
  }, [inbox.data]);
  const owner = kind === "shelf" && item ? shelfOwner(item) : undefined;
  const slides = useMemo(
    () =>
      newestFirst((shelf.data?.files ?? []).filter((f) => owner && f.thread === owner)).map(
        (f) => f.path,
      ),
    [shelf.data, owner],
  );
  const slide = item && slides.includes(item) ? item : undefined;
  const reading = slide ? undefined : item;
  // A link straight to a thread's file shows the slides alone. Opened from the list, they stack
  // on the drawer, which stays open to keep its place.
  const needsDrawer = !!kind && !slide && !(owner && shelf.isPending);

  useEffect(() => {
    const node = dialog.current!;
    if (needsDrawer && !node.open) {
      node.showModal();
      node.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    } else if (!kind && node.open) node.close();
  }, [kind, needsDrawer]);

  const groups = useMemo(
    () => groupShelf(shelf.data?.files ?? [], titles, filter),
    [shelf.data, titles, filter],
  );
  const topics = memory.data?.topics ?? [];
  const tabs = [
    { id: "memory", label: "記憶", glyph: BookOpen, count: memory.data?.topics.length },
    { id: "shelf", label: "ファイル一覧", glyph: FolderOpen, count: shelf.data?.files.length },
  ] as const;

  const drawer = (
    <dialog
      ref={dialog}
      className="library"
      aria-label="記憶とファイル"
      onClose={() => kind && open(undefined)}
      onClick={(event) => {
        // A click on the backdrop lands on the dialog element itself.
        if (event.target === event.currentTarget) event.currentTarget.close();
      }}
    >
      <div className="library-panel">
        <div className="library-head">
          <div className="segmented" role="tablist" aria-label="記憶とファイル">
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
          <div className={`library-body is-${kind}${reading ? " has-item" : ""}`}>
            <nav
              className="library-list"
              aria-label={kind === "memory" ? "記憶の一覧" : "ファイル一覧"}
            >
              {kind === "shelf" && (
                <label className="library-filter">
                  <span className="sr-only">パスやスレッド名で絞り込む</span>
                  <input
                    type="search"
                    placeholder="パスやスレッド名で絞り込む"
                    value={filter}
                    onChange={(e) => {
                      setFilter(e.target.value);
                      // Reset only when switching between browsing and filtering.
                      if (!filter.trim() !== !e.target.value.trim()) setToggled(new Set());
                    }}
                  />
                </label>
              )}
              {kind === "memory" ? (
                !memory.data ? (
                  loading(memory.error)
                ) : topics.length === 0 ? (
                  <p className="muted small m-0">このプロジェクトにはまだ記憶がありません。</p>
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
              ) : groups.length === 0 ? (
                <p className="muted small m-0">
                  {filter ? "一致するファイルはありません。" : "保存済みのファイルはありません。"}
                </p>
              ) : (
                <ul className="library-groups">
                  {groups.map((group) => (
                    <ShelfSection
                      key={group.id}
                      group={group}
                      item={item}
                      expanded={
                        (!!filter.trim() || group.id === "common") !== toggled.has(group.id)
                      }
                      toggle={() =>
                        setToggled((ids) => {
                          const next = new Set(ids);
                          if (!next.delete(group.id)) next.add(group.id);
                          return next;
                        })
                      }
                    />
                  ))}
                </ul>
              )}
            </nav>
            <section className="library-reader" aria-label="本文">
              {reading ? (
                <Reader key={kind + reading} kind={kind} item={reading} back={() => open(kind)} />
              ) : (
                <p className="muted small library-empty">一覧から項目を選ぶと、ここに内容が表示されます。</p>
              )}
            </section>
          </div>
        )}
      </div>
    </dialog>
  );
  return (
    <>
      {drawer}
      {slide && owner && (
        <ShelfSlides
          key={owner}
          thread={owner}
          paths={slides}
          initialPath={slide}
          onSelect={(path) => open("shelf", path, true)}
          onClose={() => open(dialog.current?.open ? "shelf" : undefined)}
        />
      )}
    </>
  );
}
