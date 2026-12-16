import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Camera, Download, File, Files, FolderOpen, Loader2, Plus, X } from "lucide-react";
import { MAX_ATTACHMENTS, type Attachment } from "../../types.ts";
import { api, errorText, shelfQuery } from "./data.ts";
import { groupShelf, shelfName } from "./model/shelf.ts";
import { projectBase } from "./model/routes.ts";
import { Button } from "./ui/index.tsx";
import { useWorkspace } from "./workspace-context.ts";
import "./attachments.css";

const maxBytes = 8 * 1024 * 1024;
const thumbnailSize = 96;
const raster = (mime?: string) => /^(?:image\/(?:png|jpeg|webp|gif))$/.test(mime ?? "");
const shelfUrl = (project: string, path: string) =>
  projectBase(project) + "/shelf/" + path.split("/").map(encodeURIComponent).join("/");
const size = (bytes: number) =>
  bytes < 1024
    ? bytes + " B"
    : bytes < 1024 * 1024
      ? (bytes / 1024).toFixed(1) + " KiB"
      : (bytes / (1024 * 1024)).toFixed(1) + " MiB";

export type AttachmentSource = globalThis.File | { path: string; bytes: number };
export type DraftFile = {
  key: string;
  name: string;
  bytes?: number | undefined;
  mime?: string;
  id?: string;
  sha256?: string;
  // Staged IDs cannot be read from the shelf. Keep only a small local preview.
  thumbnail?: string | undefined;
  previewPath?: string | undefined;
  source?: AttachmentSource;
  error?: string;
};

// The same snapshot can be represented by a staged ID or a committed shelf ID.
export function sameAttachment(a: DraftFile, b: DraftFile) {
  return (
    !!a.id &&
    !!b.id &&
    (a.id === b.id || (!!a.sha256 && a.sha256 === b.sha256 && a.name === b.name))
  );
}

export function newDraftFile(source: AttachmentSource, key: string): DraftFile {
  return "path" in source
    ? { key, name: source.path.split("/").at(-1)!, bytes: source.bytes, source }
    : { key, name: source.name, bytes: source.size, source };
}

export function selectionError(count: number, files: DraftFile[]) {
  if (count + files.length > MAX_ATTACHMENTS) return "添付できるのは1投稿につき4件までです。";
  const large = files.find((file) => (file.bytes ?? 0) > maxBytes);
  return large ? large.name + " は8 MiBを超えています。" : undefined;
}

// The page CSP allows only same-origin images. Draw the decoded local raster to
// canvas without a blob: or data: URL, and retain just the small preview on reload.
async function thumbnail(file: Blob) {
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = thumbnailSize;
    const ctx = canvas.getContext("2d")!;
    const scale = Math.min(thumbnailSize / bitmap.width, thumbnailSize / bitmap.height);
    const w = bitmap.width * scale,
      h = bitmap.height * scale;
    ctx.drawImage(bitmap, (thumbnailSize - w) / 2, (thumbnailSize - h) / 2, w, h);
    return btoa(String.fromCharCode(...ctx.getImageData(0, 0, thumbnailSize, thumbnailSize).data));
  } finally {
    bitmap.close();
  }
}

export function UploadTask({
  project,
  file,
  settle,
}: {
  project: string;
  file: DraftFile;
  settle: (file: DraftFile) => void;
}) {
  // Publishing the thumbnail replaces the draft entry, but keeps its upload running.
  const { key, name, bytes } = file;
  const source = file.source!;
  const update = useEffectEvent(settle);
  useEffect(() => {
    const abort = new AbortController();
    async function upload() {
      try {
        const shelf = "path" in source;
        const preview =
          !shelf && (raster(source.type) || /^image\/(avif|heic|heif)$/.test(source.type))
            ? thumbnail(source)
                .then((pixels) => {
                  if (!abort.signal.aborted)
                    update({ key, name, bytes, source, thumbnail: pixels });
                  return pixels;
                })
                .catch(() => undefined)
            : undefined;
        const base = projectBase(project) + "/attachments/";
        const { attachment } = await api<{ attachment: Attachment }>(
          shelf ? base + "copy" : base + "upload?name=" + encodeURIComponent(source.name),
          shelf ? { path: source.path } : source,
          abort.signal,
        );
        const pixels =
          !shelf && !preview && raster(attachment.mime)
            ? await thumbnail(source).catch(() => undefined)
            : await preview;
        if (!abort.signal.aborted)
          update({
            ...attachment,
            key,
            thumbnail: pixels,
            previewPath: shelf ? source.path : undefined,
          });
      } catch (error) {
        if (abort.signal.aborted) return;
        abort.abort(); // Ignore a local decode that finishes after the upload failed.
        update({ key, name, bytes, error: "添付に失敗しました。" + errorText(error) });
      }
    }
    void upload();
    return () => abort.abort();
  }, [project, key, name, bytes, source]);
  return null;
}

function LocalThumbnail({ pixels }: { pixels: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const ctx = canvas.current?.getContext("2d");
    if (!ctx) return;
    // A draft saved before a reload can still hold a 48px thumbnail.
    const rgba = Uint8Array.from(atob(pixels), (c) => c.charCodeAt(0));
    const edge = Math.sqrt(rgba.length / 4);
    ctx.canvas.width = ctx.canvas.height = edge;
    const data = ctx.createImageData(edge, edge);
    data.data.set(rgba);
    ctx.putImageData(data, 0, 0);
  }, [pixels]);
  return <canvas ref={canvas} width={thumbnailSize} height={thumbnailSize} aria-hidden="true" />;
}

export function AttachmentPreview({
  files,
  error,
  disabled,
  remove,
}: {
  files: DraftFile[];
  error?: string | undefined;
  disabled: boolean;
  remove: (key: string) => void;
}) {
  const { project } = useWorkspace();
  const retired = useQuery({
    ...shelfQuery(project),
    enabled: files.some((file) => !!file.previewPath),
  }).data?.retired;
  return (
    <>
      {!!files.length && (
        <ul className="attachment-strip" aria-label="送信前の添付">
          {files.map((file) => (
            <li key={file.key} className="attachment-chip">
              <span className="attachment-icon">
                {file.thumbnail ? (
                  <LocalThumbnail pixels={file.thumbnail} />
                ) : raster(file.mime) && file.previewPath && !retired?.[file.previewPath] ? (
                  <img src={shelfUrl(project, file.previewPath)} alt="" />
                ) : file.source ? (
                  <Loader2 className="animate-spin" />
                ) : (
                  <File />
                )}
              </span>
              <span className="attachment-info">
                <span title={file.name}>{file.name}</span>
                <small>
                  {file.bytes !== undefined && size(file.bytes)}
                  {file.source && " · アップロード中…"}
                  {file.previewPath && retired?.[file.previewPath] && " · 元のファイルは削除済み"}
                </small>
                {file.error && <small role="alert">{file.error}</small>}
              </span>
              <Button
                size="xs"
                variant="ghost"
                disabled={disabled}
                aria-label={file.name + " を外す"}
                onClick={() => remove(file.key)}
              >
                <X size={16} />
              </Button>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p className="attachment-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

export function AttachmentPicker({
  disabled,
  add,
}: {
  disabled: boolean;
  add: (sources: AttachmentSource[]) => void;
}) {
  const { project, inbox } = useWorkspace();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const [showShelf, setShowShelf] = useState(false);
  const shelf = useQuery({ ...shelfQuery(project), enabled: showShelf });
  function pick(files: FileList | null) {
    if (files?.length && !disabled) add(Array.from(files));
  }
  return (
    <>
      <Button
        size="sm"
        variant="secondary"
        disabled={disabled}
        onClick={() => dialog.current?.showModal()}
      >
        <Plus size={16} />
        <span>添付</span>
      </Button>
      <input
        hidden
        ref={input}
        type="file"
        multiple
        aria-label="端末のファイル"
        onChange={(e) => {
          pick(e.target.files);
          e.target.value = "";
        }}
      />
      <input
        hidden
        ref={camera}
        type="file"
        accept="image/*"
        capture="environment"
        aria-label="カメラで撮影"
        onChange={(e) => {
          pick(e.target.files);
          e.target.value = "";
        }}
      />
      <dialog
        ref={dialog}
        className="attachment-dialog"
        aria-label="添付を選ぶ"
        onClose={() => setShowShelf(false)}
      >
        <div className="attachment-heading">
          <h2>{showShelf ? "プロジェクトのファイル一覧" : "添付を選ぶ"}</h2>
          <Button
            size="sm"
            variant="ghost"
            aria-label="閉じる"
            onClick={() => dialog.current?.close()}
          >
            <X size={18} />
          </Button>
        </div>
        {showShelf ? (
          <div className="attachment-options">
            {shelf.isError ? (
              <p role="alert">ファイル一覧を読み込めませんでした。{errorText(shelf.error)}</p>
            ) : !shelf.data ? (
              <p>読み込み中…</p>
            ) : shelf.data.files.length === 0 ? (
              <p>保存済みのファイルはありません。</p>
            ) : (
              groupShelf(
                shelf.data.files,
                new Map(inbox.threads.map((t) => [t.thread, t.title] as const)),
              ).map((group) => (
                <details key={group.id} open={group.id === "common"}>
                  <summary>
                    {group.title} <small>{group.files.length} 件</small>
                  </summary>
                  <div className="attachment-options">
                    {group.files.map((f) => (
                      <Button
                        key={f.path}
                        variant="secondary"
                        disabled={disabled}
                        onClick={() => {
                          dialog.current?.close();
                          add([f]);
                        }}
                      >
                        <File size={18} />
                        <span>{shelfName(f.path)}</span>
                        <small>{size(f.bytes)}</small>
                      </Button>
                    ))}
                  </div>
                </details>
              ))
            )}
          </div>
        ) : (
          <div className="attachment-options">
            <Button
              variant="secondary"
              disabled={disabled}
              onClick={() => {
                dialog.current?.close();
                input.current?.click();
              }}
            >
              <Files size={18} />
              写真・ファイルを選ぶ
            </Button>
            <Button
              variant="secondary"
              disabled={disabled}
              onClick={() => {
                dialog.current?.close();
                camera.current?.click();
              }}
            >
              <Camera size={18} />
              カメラで撮影
            </Button>
            <Button variant="secondary" disabled={disabled} onClick={() => setShowShelf(true)}>
              <FolderOpen size={18} />
              保存済みのファイルから選ぶ
            </Button>
          </div>
        )}
      </dialog>
    </>
  );
}

export function MessageAttachments({ files }: { files: Attachment[] }) {
  const { project } = useWorkspace();
  const dialog = useRef<HTMLDialogElement>(null);
  const [image, setImage] = useState<Attachment>();
  return (
    <div className="message-attachments">
      {files.map((f) =>
        raster(f.mime) ? (
          <button
            type="button"
            key={f.id}
            className="attachment-photo"
            aria-label={f.name + " を拡大"}
            onClick={() => {
              setImage(f);
              dialog.current?.showModal();
            }}
          >
            <img src={shelfUrl(project, f.id)} alt={f.name} loading="lazy" />
          </button>
        ) : (
          <a
            key={f.id}
            className="attachment-download"
            href={shelfUrl(project, f.id)}
            download={f.name}
          >
            <File size={20} />
            <span className="attachment-info">
              <span>{f.name}</span>
              <small>{size(f.bytes)}</small>
            </span>
            <Download size={16} />
          </a>
        ),
      )}
      <dialog
        ref={dialog}
        className="attachment-dialog attachment-lightbox"
        aria-label="画像の拡大表示"
        onClose={() => setImage(undefined)}
      >
        <div className="attachment-heading">
          <h2>{image?.name}</h2>
          <Button
            size="sm"
            variant="ghost"
            aria-label="閉じる"
            onClick={() => dialog.current?.close()}
          >
            <X size={18} />
          </Button>
        </div>
        {image && <img src={shelfUrl(project, image.id)} alt={image.name} />}
      </dialog>
    </div>
  );
}
