import { useQuery } from "@tanstack/react-query";
import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  FileText,
  FolderOpen,
  Minus,
  Plus,
  X,
} from "lucide-react";
import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ThreadResponse } from "../types.ts";
import { Chat } from "./Chat.tsx";
import { ChatScroll, type ReadingPosition } from "./ChatScroll.tsx";
import { WorkingSlot } from "./LiveOutput.tsx";
import { IMAGE, libraryContent, RetiredShot, shelfUrl } from "./Library.tsx";
import { shelfQuery, threadQuery } from "./data.ts";
import { diagnosticFor } from "./model/diagnostics.ts";
import { shelfName as nameOf } from "./model/shelf.ts";
import { threadTimeline } from "./model/timeline.ts";
import { DifferenceMarks } from "./DifferenceMarks.tsx";
import type { Difference } from "./image-difference.ts";
import { SanitizedContent } from "./SanitizedContent.tsx";
import { Button } from "./ui/index.tsx";
import { useWorkspace, WorkspaceContext } from "./workspace-context.ts";

// Pages outside the workspace (the decision queue) name the project themselves.
const ShelfProject = createContext<string | null>(null);
function useShelfProject(given?: string): string {
  const named = useContext(ShelfProject);
  const workspace = useContext(WorkspaceContext);
  const project = given ?? named ?? workspace?.project;
  if (!project) throw new Error("Project workspace required");
  return project;
}

export function Thumbnail({ path, project: given }: { path: string; project?: string }) {
  const project = useShelfProject(given);
  return IMAGE.test(path) ? (
    <img src={shelfUrl(project, path)} alt="" loading="lazy" />
  ) : (
    <FileText aria-hidden="true" />
  );
}

export function useThreadShelf(data: ThreadResponse) {
  const { project } = useWorkspace();
  const shelf = useQuery(shelfQuery(project));
  const retired = Object.entries(shelf.data?.retired ?? {})
    .filter(([path]) => path.startsWith(data.view.thread + "/"));
  const files = [
    ...new Set([
      ...data.images.filter((path) => !shelf.data?.retired?.[path]),
      ...(shelf.data?.files ?? [])
        .filter((file) => file.thread === data.view.thread)
        .map((file) => file.path),
    ]),
  ];
  return { files, retired };
}

export function Shots({
  data,
  imagesOnly = false,
}: {
  data: ThreadResponse;
  imagesOnly?: boolean;
}) {
  const [selected, select] = useState<string | null>(null);
  const { files: shelf, retired } = useThreadShelf(data);
  const paths = imagesOnly ? shelf.filter((path) => IMAGE.test(path)) : shelf;
  if (!paths.length && !retired.length) return null;
  return (
    <div className="panel shots">
      <div className="flex items-center gap-1.5 muted small font-medium">
        <FolderOpen className="size-3.5" aria-hidden="true" />
        {imagesOnly ? "保存済みの画像" : "保存済みのファイル"}（{paths.length} 件）
      </div>
      <div className="shot-grid">
        {paths.map((path) => (
          <button
            type="button"
            className="shot"
            key={path}
            aria-haspopup="dialog"
            onClick={() => select(path)}
          >
            <Thumbnail path={path} />
            <span className="shot-name small">{nameOf(path)}</span>
          </button>
        ))}
      </div>
      {retired.map(([path, commit]) => (
        <div key={path} className="small muted">
          {nameOf(path)}　<RetiredShot commit={commit} />
        </div>
      ))}
      {selected && paths.includes(selected) && (
        <ShelfSlides
          thread={data.view.thread}
          paths={paths}
          initialPath={selected}
          onClose={() => select(null)}
        />
      )}
    </div>
  );
}

function ThreadContext({ thread }: { thread: string }) {
  const { project, detailShown } = useWorkspace();
  const query = useQuery(threadQuery(project, thread, detailShown));
  if (!query.data)
    return (
      <div className="p-4">{query.isError ? "会話を読み込めませんでした。" : "読み込み中…"}</div>
    );
  return <ConversationPane data={query.data} />;
}

function ConversationPane({ data }: { data: ThreadResponse }) {
  const { project, inbox, diagnostics, detailShown } = useWorkspace();
  const { view } = data;
  const conversation = useMemo(() => threadTimeline(data, detailShown), [data, detailShown]);
  const [position] = useState<ReadingPosition>({ current: true, top: 0, offset: 0 });
  return (
    <section className="slide-thread" aria-label="スレッド">
      <h2 className="m-0 truncate font-semibold">{view.title || view.thread}</h2>
      <ChatScroll
        position={position}
        footer={
          <WorkingSlot
            working={conversation.working}
            thread={view.thread}
            turn={view.turns}
            progress={conversation.progress}
          />
        }
      >
        <Chat
          data={data}
          thread={view.thread}
          writable={false}
          scrollPosition={position}
          conversation={conversation}
          diagnostic={diagnosticFor(project, inbox, view, diagnostics, data)}
        />
      </ChatScroll>
    </section>
  );
}

function DocumentSlide({ path }: { path: string }) {
  const project = useShelfProject();
  const content = useQuery(libraryContent(project, "shelf", path));
  return (
    <div className="slide-stage p-4">
      {content.isPending ? (
        "読み込み中…"
      ) : content.data?.text == null ? (
        "プレビューできません。「別タブで開く」からダウンロードできます。"
      ) : /\.md$/i.test(path) ? (
        <>
          <SanitizedContent
            className="library-markdown"
            text={content.data.text}
            limit={Infinity}
          />
          {content.data.truncated && <p className="muted small">先頭部分のみ表示</p>}
        </>
      ) : (
        <pre className="whitespace-pre-wrap wrap-anywhere">
          {content.data.text}
          {content.data.truncated && "\n…（一部を表示）"}
        </pre>
      )}
    </div>
  );
}

function ImageSlide({ path, difference }: { path: string; difference: Difference | undefined }) {
  const project = useShelfProject();
  const stage = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ width: number; height: number }>();
  const [failed, setFailed] = useState<string | null>(null);
  const [fit, setFit] = useState(1);
  const [zoom, setZoom] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!size) return;
    const el = stage.current!;
    const measure = () =>
      setFit(Math.min(1, el.clientWidth / size.width, el.clientHeight / size.height));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [size]);
  const scale = zoom ?? fit;
  const minimum = Math.min(fit, 0.1);
  if (failed === path)
    return <div className="slide-stage p-4">画像を表示できません。別タブで開いてください。</div>;
  return (
    <>
      <div className="slide-stage slide-image" ref={stage} tabIndex={0} aria-label="画像">
        <div className="slide-picture">
          <img
            src={shelfUrl(project, path)}
            alt={nameOf(path)}
            width={size ? Math.max(1, Math.floor(size.width * scale)) : undefined}
            onLoad={({ currentTarget }) =>
              setSize({ width: currentTarget.naturalWidth, height: currentTarget.naturalHeight })
            }
            onError={() => setFailed(path)}
          />
          <DifferenceMarks difference={difference} />
        </div>
      </div>
      <div className="slide-zoom">
        <Button
          size="icon"
          aria-label="縮小"
          disabled={!size || scale <= minimum}
          onClick={() => setZoom(Math.max(minimum, scale / 1.25))}
        >
          <Minus size={16} />
        </Button>
        <output>{Math.round(scale * 100)}%</output>
        <Button
          size="icon"
          aria-label="拡大"
          disabled={!size || scale >= 8}
          onClick={() => setZoom(Math.min(8, scale * 1.25))}
        >
          <Plus size={16} />
        </Button>
        <Button size="sm" aria-pressed={zoom === null} onClick={() => setZoom(null)}>
          フィット
        </Button>
        <Button size="sm" onClick={() => setZoom(1)}>
          等倍
        </Button>
      </div>
    </>
  );
}

export type ShelfSlidesProps = {
  thread: string;
  /** Full shelf paths, including the owner directory, in display order. */
  paths: readonly string[];
  initialPath: string;
  /** Makes the slide controlled: report the choice here and pass it back as initialPath. */
  onSelect?: (path: string) => void;
  onClose: () => void;
  /**
   * The paths are versions of one screen: what each stands for, shown before its name. Moving
   * between them keeps the zoom and the place.
   */
  labels?: Readonly<Record<string, string>>;
  /** Where the versions differ, marked on each of them. */
  difference?: Difference | undefined;
  /**
   * Outside the workspace: the project to read the shelf from. The slides then leave out the
   * thread's conversation, which needs the workspace; the page around them gives the context.
   */
  project?: string;
};

export function ShelfSlides(props: ShelfSlidesProps) {
  return props.project ? (
    <ShelfProject.Provider value={props.project}>
      <Slides {...props} conversation={false} />
    </ShelfProject.Provider>
  ) : (
    <Slides {...props} conversation />
  );
}

function Slides({
  thread,
  paths,
  initialPath,
  onSelect,
  onClose,
  labels,
  difference,
  conversation,
}: ShelfSlidesProps & { conversation: boolean }) {
  const project = useShelfProject();
  const [local, setLocal] = useState(initialPath);
  const selected = onSelect ? initialPath : local;
  const select = onSelect ?? setLocal;

  const dialog = useRef<HTMLDialogElement>(null);
  const current = useRef<HTMLButtonElement>(null);
  const focusSlide = useRef(false);
  const index = Math.max(0, paths.indexOf(selected));
  const path = paths[index];
  const move = (step: number) => select(paths[(index + step + paths.length) % paths.length]!);
  useLayoutEffect(() => {
    dialog.current?.showModal();
  }, [!!path]);
  useLayoutEffect(() => {
    if (focusSlide.current) current.current?.focus({ preventScroll: true });
    focusSlide.current = false;
    current.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [path]);
  if (!path) return null;
  return (
    <dialog
      className={conversation ? "shelf-slides" : "shelf-slides is-solo"}
      aria-label="保存済みのファイル"
      ref={dialog}
      // React bubbles close events, including those of image previews inside the conversation.
      onClose={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={(e) => {
        if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.defaultPrevented) return;
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        if (
          e.target instanceof HTMLElement &&
          e.target.closest("input, textarea, select, [contenteditable], dialog") !== e.currentTarget
        )
          return;
        e.preventDefault();
        // Zoom controls unmount on navigation. Keep subsequent arrow keys in this dialog.
        focusSlide.current = paths.length > 1;
        move(e.key === "ArrowLeft" ? -1 : 1);
      }}
    >
      <header>
        <span className="truncate flex-1 font-semibold" aria-live="polite" title={nameOf(path)}>
          {labels?.[path] && `${labels[path]}　`}
          {nameOf(path)}
        </span>
        <a
          href={shelfUrl(project, path)}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 small"
        >
          別タブで開く <ExternalLink size={14} />
        </a>
        <Button
          size="icon"
          variant="ghost"
          aria-label="閉じる"
          onClick={() => dialog.current?.close()}
        >
          <X size={18} />
        </Button>
      </header>
      <section className="slide-view" aria-label="スライドショー">
        {IMAGE.test(path) ? (
          // Labelled pictures are versions of one screen: keep the zoom and place between them.
          <ImageSlide key={labels ? "versions" : path} path={path} difference={difference} />
        ) : (
          <DocumentSlide key={path} path={path} />
        )}
        <div className="slide-nav">
          <Button
            size="icon"
            aria-label="前へ"
            disabled={paths.length === 1}
            onClick={() => move(-1)}
          >
            <ChevronLeft size={18} />
          </Button>
          <span>
            {index + 1} / {paths.length}
          </span>
          <Button
            size="icon"
            aria-label="次へ"
            disabled={paths.length === 1}
            onClick={() => move(1)}
          >
            <ChevronRight size={18} />
          </Button>
          <div className="slide-strip">
            {paths.map((item) => (
              <button
                key={item}
                type="button"
                ref={item === path ? current : null}
                aria-current={item === path}
                title={nameOf(item)}
                aria-label={nameOf(item)}
                onClick={() => select(item)}
              >
                <Thumbnail path={item} />
              </button>
            ))}
          </div>
        </div>
      </section>
      {conversation && <ThreadContext key={thread} thread={thread} />}
    </dialog>
  );
}
