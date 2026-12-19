// A thread normally publishes a committed Git blob. Only the reserved outbox
// accepts uncommitted bytes, through the descriptor-checked reader before snapshot.
import { inspectOutboxFile } from "./read-safety.ts";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, extname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  acquireKeyedLock,
  atomicWrite,
  ensurePrivateSubdir,
  failure,
  isMissing,
} from "../state.ts";
import type { SessionRecord } from "../state.ts";
import {
  MAX_ATTACHMENTS,
  type Attachment,
  type Resolution,
  type ResolutionShots,
} from "./types.ts";
import { checkThread, projectPath, requireActiveProject } from "./store.ts";
import type { Event, NewEvent } from "./store.ts";

export const FILE_BYTES = 8 * 1024 * 1024;
const SHELF_READ_LIMIT = 256 * 1024;
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
export function shelfPath(value: string): string | null {
  if (value.startsWith("/") || value.includes("\\")) return null;
  const parts = value.split("/");
  if (parts.length > 8 || parts.some((part) => !SEGMENT.test(part) || part === "..")) return null;
  return parts.join("/");
}
export function ensureShelfRoot(dir: string, project: string) {
  return ensurePrivateSubdir(projectPath(dir, project), "files");
}
export function shelfRoot(dir: string, project: string): string {
  return join(projectPath(dir, project), "files");
}
export function validShelfPath(relativePath: string): boolean {
  if (SNAPSHOT.test(relativePath) && Buffer.byteLength(basename(relativePath)) <= 100) return true;
  const [owner, ...parts] = relativePath.split("/");
  return (
    (owner === "human" || /^t-[0-9a-f]{8}$/.test(owner ?? "")) &&
    shelfPath(parts.join("/")) !== null
  );
}

// Hold the directory descriptors during the operation. Linux resolves subsequent
// components against the pinned parent even if another process renames it.
function inDirectory<T>(
  root: string,
  parts: string[],
  create: boolean,
  use: (parent: string) => T,
): T {
  let parent = root;
  const dirs: number[] = [];
  try {
    for (const part of ["", ...parts]) {
      parent = join(parent, part);
      if (create && part) {
        try {
          mkdirSync(parent, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
      const fd = openSync(
        parent,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      dirs.push(fd);
      if ((fstatSync(fd).mode & 0o022) !== 0) throw failure(3, "Unsafe shelf directory");
      if (process.platform === "linux") parent = "/proc/self/fd/" + fd;
    }
    return use(parent);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "ENXIO" || code === "ENOTDIR")
      throw failure(3, "Unsafe shelf path");
    throw error;
  } finally {
    for (const fd of dirs) closeSync(fd);
  }
}
function readLeaf(path: string, limit: number, preview: boolean) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.nlink !== 1)
      throw failure(3, "Unsafe shelf file");
    if (!preview && stat.size > limit) throw failure(2, "File exceeds " + limit + " bytes");
    const data = Buffer.alloc(Math.min(stat.size, limit));
    let offset = 0;
    while (offset < data.length) {
      const count = readSync(fd, data, offset, data.length - offset, null);
      if (!count) throw failure(3, "File changed during read");
      offset += count;
    }
    const after = fstatSync(fd);
    if (stat.size !== after.size || stat.mtimeMs !== after.mtimeMs)
      throw failure(3, "File changed during read");
    return { data, bytes: stat.size, mtime: stat.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

function privateBytes(root: string, parts: string[], limit: number, preview = false) {
  try {
    return inDirectory(root, parts.slice(0, -1), false, (parent) =>
      readLeaf(join(parent, parts.at(-1)!), limit, preview),
    );
  } catch (error) {
    if (isMissing(error as NodeJS.ErrnoException)) return null;
    throw error;
  }
}
export function shelfBytes(dir: string, project: string, path: string) {
  if (!validShelfPath(path)) throw failure(2, "Invalid shelf path");
  return privateBytes(shelfRoot(dir, project), path.split("/"), FILE_BYTES)?.data ?? null;
}
export function readShelfFile(dir: string, project: string, path: string) {
  if (!validShelfPath(path)) throw failure(2, "Invalid shelf path");
  const file = privateBytes(shelfRoot(dir, project), path.split("/"), SHELF_READ_LIMIT, true);
  if (!file) return null;
  const { data, bytes } = file;
  const truncated = bytes > SHELF_READ_LIMIT;
  const binary = data.includes(0);
  const text = binary
    ? null
    : truncated
      ? new StringDecoder("utf8").write(data)
      : data.toString("utf8");
  return { path, text, bytes, truncated, binary };
}
function store(
  dir: string,
  project: string,
  owner: string,
  path: string,
  data: Buffer,
): { sha256: string; bytes: number } {
  const parts = path.split("/");
  inDirectory(projectPath(dir, project), ["files", owner, ...parts.slice(0, -1)], true, (parent) =>
    atomicWrite(join(parent, parts.at(-1)!), data),
  );
  return { sha256: createHash("sha256").update(data).digest("hex"), bytes: data.length };
}
function git(
  cwd: string,
  args: string[],
): { status: number | null; stdout: Buffer; stderr: string } {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    shell: false,
    maxBuffer: FILE_BYTES + 1024,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? Buffer.alloc(0),
    stderr: result.stderr?.toString() ?? "",
  };
}
// The host supplies the bytes directly. Never open an output path from the worktree.
export function putVerifyScreenshot(
  dir: string,
  project: string,
  started: Event,
  data: Buffer,
): NewEvent {
  const thread = checkThread(String(started.about), false);
  const name = `verify-${started.seq}.png`;
  if (data.length > FILE_BYTES || !rasterMime(name, data))
    throw failure(2, "verify の標準出力に 8 MiB 以下の PNG が必要です");
  return {
    kind: "file.put",
    origin: "hub",
    thread,
    path: `${thread}/${name}`,
    started: started.seq,
    commit: started.commit,
    ...store(dir, project, thread, name, data),
  };
}

// A picture of one scene, beside the check's sheet: <thread>/verify-<seq>-<scene>.png. It names
// its check (started) and scene; capture retention keeps to the sheet and leaves these alone.
export function putVerifyScene(
  dir: string,
  project: string,
  started: Event,
  scene: string,
  data: Buffer,
): NewEvent {
  const thread = checkThread(String(started.about), false);
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(scene)) throw failure(2, "Invalid verify scene name");
  const name = `verify-${started.seq}-${scene}.png`;
  if (data.length > FILE_BYTES || !rasterMime(name, data))
    throw failure(2, "場面ごとの画像に 8 MiB 以下の PNG が必要です");
  return {
    kind: "file.put",
    origin: "hub",
    thread,
    path: `${thread}/${name}`,
    started: started.seq,
    scene,
    commit: started.commit,
    ...store(dir, project, thread, name, data),
  };
}

// A preview is local to the requesting thread. Never replace a pre-existing shelf entry.
export function putPreview(dir: string, project: string, started: Event, data: Buffer): NewEvent {
  const thread = checkThread(String(started.thread), false);
  const name = `preview-${started.seq}.png`;
  if (data.length > FILE_BYTES || !rasterMime(name, data)) throw failure(2, "Invalid preview PNG");
  inDirectory(projectPath(dir, project), ["files", thread], true, (parent) =>
    writeFileSync(join(parent, name), data, { flag: "wx", mode: 0o600 }),
  );
  return {
    kind: "file.put",
    origin: "hub",
    thread,
    path: thread + "/" + name,
    preview: started.seq,
    commit: started.commit,
    bytes: data.length,
    sha256: createHash("sha256").update(data).digest("hex"),
  };
}

// Returns the file.put event, or a rejection reason.
export function putFromBranch(
  dir: string,
  record: SessionRecord,
  path: string,
  from: string,
  tainted: boolean,
  sourceKind: "branch" | "outbox" = "branch",
): NewEvent | string {
  if (record.mode !== "worktree" || record.worktree === null)
    return "file.put needs a worktree thread";
  const target = shelfPath(path);
  const source = shelfPath(sourceKind === "outbox" ? from.slice(".casm-outbox/".length) : from);
  if (target === null || source === null) return "bad path";
  // Reserve the thread-root entry even before capture, including directory creation
  // and case variants on case-insensitive filesystems. Pictures per scene
  // (verify-<seq>-<scene>.png) are the hub's too.
  if (/^verify-[0-9]+(?:-[^/]*)?\.png(?:\/|$)/i.test(target))
    return "reserved verify screenshot path";
  if (/^preview-[0-9]+\.png(?:\/|$)/i.test(target)) return "reserved preview screenshot path";
  const file =
    sourceKind === "outbox"
      ? inspectOutboxFile(record.worktree.path, from)
      : branchBlob(record.worktree, source);
  if (!file.data) return file.problem;
  const thread = record.project!.thread;
  const stored = store(dir, record.project!.name, thread, target, file.data);
  return {
    kind: "file.put",
    origin: "agent",
    thread,
    path: `${thread}/${target}`,
    ...stored,
    tainted,
  };
}

function branchBlob({ repo, branch }: NonNullable<SessionRecord["worktree"]>, source: string) {
  const tree = git(repo, ["ls-tree", branch, "--", source]);
  const entry = tree.stdout.toString().trim();
  if (tree.status !== 0 || entry === "") return { problem: "not committed on the branch" };
  const [mode, type] = entry.split(/\s+/);
  if (type !== "blob" || mode === "120000") return { problem: "not a regular file" };
  const size = git(repo, ["cat-file", "-s", `${branch}:${source}`]);
  if (size.status !== 0 || Number(size.stdout.toString()) > FILE_BYTES)
    return { problem: `over ${FILE_BYTES} bytes` };
  const blob = git(repo, ["cat-file", "blob", `${branch}:${source}`]);
  if (blob.status !== 0) return { problem: "cannot read the blob" };
  return { data: blob.stdout };
}
export function putByPerson(dir: string, project: string, path: string, src: string): NewEvent {
  const target = shelfPath(path);
  if (target === null || target === "att" || target.startsWith("att/"))
    throw failure(2, "Invalid or reserved shelf path");
  const stat = lstatSync(src);
  if (!stat.isFile()) throw failure(2, "Source must be a regular file");
  if (stat.size > FILE_BYTES) throw failure(2, `Source is over ${FILE_BYTES} bytes`);
  const stored = store(dir, project, "human", target, readFileSync(src));
  return { kind: "file.put", origin: "human", thread: "human", path: `human/${target}`, ...stored };
}
// A file.put names the shelf path with its owner directory (putFromBranch, putByPerson); older
// or hand-written events may leave the owner out.
export function shelfPathOf(event: Event): string {
  const path = String(event.path);
  return path.startsWith(`${event.thread}/`) ? path : `${event.thread}/${path}`;
}
export function retiredShots(events: Event[]) {
  const retired = new Map<string, Event>();
  const puts = new Map<number, Event>();
  for (const e of events) {
    if (e.kind === "file.put" && e.origin === "hub") puts.set(e.seq, e);
    if (e.kind !== "capture.retired" || e.origin !== "hub" || typeof e.path !== "string") continue;
    const put = puts.get(Number(e.put));
    if (put && put.thread === e.thread && put.path === e.path && put.sha256 === e.sha256 &&
        put.commit === e.commit && put.bytes === e.bytes) retired.set(e.path, e);
  }
  return retired;
}

// The pictures a person compares to answer the question about a resolved conflict: those of the
// last check at the approved head before the approval, and of the last one at the new head,
// paired by scene. Read from the ledger each time, so stored comparisons get them as well.
export function resolutionShots(
  events: Event[],
  thread: string,
  approval: Event,
  { from, head }: Pick<Resolution, "from" | "head">,
): ResolutionShots[] {
  const retired = retiredShots(events);
  const puts = events.filter(
    (e) =>
      e.kind === "file.put" &&
      e.origin === "hub" &&
      e.thread === thread &&
      e.started &&
      e.preview === undefined &&
      !retired.has(String(e.path)),
  );
  const taken = (commit: string, until = Infinity) => {
    const mine = puts.filter((e) => commit && e.commit === commit && e.seq < until);
    const last = mine.at(-1)?.started;
    return new Map(
      mine.filter((e) => e.started === last).map((e) => [String(e.scene ?? ""), e] as const),
    );
  };
  const before = taken(from, approval.seq);
  const after = taken(head);
  const side = (e: Event) => ({ path: String(e.path), at: e.at });
  return [...new Set([...before.keys(), ...after.keys()])].toSorted().map((scene) => {
    const old = before.get(scene);
    const now = after.get(scene);
    return {
      ...(scene && { scene }),
      ...(old && { before: side(old) }),
      ...(now && { after: side(now) }),
      ...(!!old?.sha256 && old.sha256 === now?.sha256 && { same: true }),
    };
  });
}

export function checkedCapture(dir: string, project: string, put: Event, remove = false) {
  const path = String(put.path);
  if (put.thread !== path.split("/")[0] || put.origin !== "hub" ||
      !/^t-[a-f0-9]{8}\/(verify|preview)-[1-9]\d*\.png$/.test(path))
    throw failure(3, "Invalid capture path");
  return inDirectory(projectPath(dir, project), ["files", put.thread!], false, (parent) => {
    const file = join(parent, basename(path));
    const { data, bytes } = readLeaf(file, FILE_BYTES, false);
    if (bytes !== put.bytes || !rasterMime(path, data) ||
        createHash("sha256").update(data).digest("hex") !== put.sha256)
      throw failure(3, "Capture does not match receipt");
    if (remove) unlinkSync(file);
    return data;
  });
}

export function filesOf(events: Event[], thread: string, includeRetired = false): string[] {
  const retired = includeRetired ? null : retiredShots(events);
  return [
    // Leave intermediate pictures on the shelf, outside delivery evidence and review reports.
    ...new Set(
      events
        .filter((e) => e.kind === "file.put" && e.thread === thread && e.preview === undefined)
        .map(shelfPathOf)
        .filter((path) => !retired?.has(path)),
    ),
  ];
}
const IMAGE = /\.(?:png|jpe?g|webp|gif)$/i;
// A worker's mark covers only the putting turn, and verify screenshots have no mark.
// Check the whole source thread at request time before trusting either kind of image.
// The scan goes past the limit so that a skipped image older than the chosen ones is still told.
export function reviewImages(events: Event[], taintByThread: Map<string, boolean>, limit: number) {
  const images: string[] = [];
  const skipped: string[] = [];
  const retired = retiredShots(events);
  for (const e of events.toReversed()) {
    if (e.kind !== "file.put" || e.preview !== undefined || !e.thread || !taintByThread.has(e.thread)) continue;
    const path = shelfPathOf(e);
    if (!IMAGE.test(path) || retired.has(path)) continue;
    if (taintByThread.get(e.thread)) {
      if (!skipped.includes(e.thread)) skipped.push(e.thread);
      continue;
    }
    if (images.length >= limit) continue;
    if (!(e.origin === "hub" || (e.origin === "agent" && e.tainted === false))) continue;
    if (!images.includes(path)) images.push(path);
  }
  return { images, skipped };
}
export function listShelf(dir: string, project: string): string[] {
  return shelfFiles(dir, project).map((file) => file.path);
}
export type ShelfEntry = { path: string; bytes: number; at: string | null; thread: string };
// The shelf as the window lists it: each file with who put it there and when (from the last
// file.put for that path; a file without one keeps its owner directory and no time).
export function shelfEntries(dir: string, project: string, events: Event[]): ShelfEntry[] {
  const put = new Map<string, Event>();
  for (const event of events) if (event.kind === "file.put") put.set(shelfPathOf(event), event);
  return shelfFiles(dir, project).map(({ path, bytes }) => ({
    path,
    bytes,
    at: put.get(path)?.at ?? null,
    thread: path.split("/", 1)[0]!,
  }));
}
function shelfFiles(dir: string, project: string): { path: string; bytes: number }[] {
  const root = shelfRoot(dir, project);
  const out: { path: string; bytes: number }[] = [];
  const walk = (current: string, prefix: string): void => {
    let names: string[];
    try {
      if (!lstatSync(current).isDirectory()) throw failure(3, "Unsafe shelf directory");
      names = readdirSync(current);
    } catch (error) {
      if (isMissing(error as NodeJS.ErrnoException)) return;
      throw error;
    }
    for (const name of names.toSorted()) {
      const stat = lstatSync(join(current, name));
      if (stat.isDirectory()) walk(join(current, name), `${prefix}${name}/`);
      else if (stat.isFile()) out.push({ path: `${prefix}${name}`, bytes: stat.size });
    }
  };
  walk(root, "");
  return out;
}

export const STAGE_TTL_MS = 24 * 60 * 60 * 1000;
const STAGE_QUOTA = FILE_BYTES * 16;
// Protocol shelf names remain ASCII. Only the final filename in the reserved snapshot
// namespace also accepts Unicode letters and numbers, so Japanese names stay readable.
const ATTACHMENT_NAME = String.raw`([\p{L}\p{N}_][\p{L}\p{M}\p{N}._-]{0,99})`;
const SNAPSHOT = new RegExp("^human/att/([0-9a-f]{64})/" + ATTACHMENT_NAME + "$", "u");
const STAGED = new RegExp("^stage:([0-9a-f]{64})/" + ATTACHMENT_NAME + "$", "u");

function safeName(input: string): string {
  const cleaned = input
    .normalize("NFKC")
    .split(/[\\/]/)
    .at(-1)!
    .replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "_")
    .replace(/^[.\p{M}-]+/u, "");
  let name = "";
  for (const char of cleaned) {
    if (Buffer.byteLength(name + char) > 100) break;
    name += char;
  }
  return name || "attachment";
}

export function rasterMime(name: string, data: Buffer): string | null {
  switch (extname(name).toLowerCase()) {
    case ".png":
      return data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
        ? "image/png"
        : null;
    case ".jpeg":
    case ".jpg":
      return data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ? "image/jpeg" : null;
    case ".webp":
      return data.length >= 12 &&
        data.toString("latin1", 0, 4) === "RIFF" &&
        data.toString("latin1", 8, 12) === "WEBP"
        ? "image/webp"
        : null;
    case ".gif":
      return ["GIF87a", "GIF89a"].includes(data.toString("latin1", 0, 6)) ? "image/gif" : null;
    default:
      return null;
  }
}

function describe(name: string, data: Buffer): Attachment {
  const sha256 = createHash("sha256").update(data).digest("hex");
  const types: Record<string, string> = {
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".pdf": "application/pdf",
    ".html": "text/html",
    ".svg": "image/svg+xml",
  };
  return {
    id: `human/att/${sha256}/${name}`,
    name,
    bytes: data.length,
    mime:
      rasterMime(name, data) ?? types[extname(name).toLowerCase()] ?? "application/octet-stream",
    sha256,
  };
}

function scanStaging(root: string, now: number) {
  let bytes = 0;
  let count = 0;
  try {
    for (const entry of readdirSync(root)) {
      const path = join(root, entry);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) continue;
      if (stat.isDirectory()) {
        // A supervisor normally removes its input copies on exit. Reclaim killed
        // supervisors' directories too, without expiring a still-running long turn.
        const input = /^input-([1-9]\d*)-[A-Za-z0-9]{6}$/.exec(entry);
        if (input && stat.mtimeMs + STAGE_TTL_MS <= now) {
          try {
            process.kill(Number(input[1]), 0);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH")
              rmSync(path, { recursive: true });
          }
        }
        continue;
      }
      if (stat.mtimeMs + STAGE_TTL_MS <= now) unlinkSync(path);
      else {
        bytes += stat.size;
        count++;
      }
    }
  } catch (error) {
    if (!isMissing(error as NodeJS.ErrnoException)) throw error;
  }
  return { bytes, count };
}

export function cleanStaging(dir: string, project: string, now = Date.now()) {
  const release = acquireKeyedLock(dir, `project:${project}`);
  try {
    inDirectory(projectPath(dir, project), [".staging"], false, (root) => scanStaging(root, now));
  } catch (error) {
    if (!isMissing(error as NodeJS.ErrnoException)) throw error;
  } finally {
    release();
  }
}

export function stageAttachment(
  dir: string,
  project: string,
  filename: string,
  data: Buffer,
): Attachment {
  if (data.length > FILE_BYTES) throw failure(2, `File exceeds ${FILE_BYTES} bytes`);
  const release = acquireKeyedLock(dir, `project:${project}`);
  try {
    requireActiveProject(dir, project);
    return inDirectory(projectPath(dir, project), [".staging"], true, (root) => {
      const usage = scanStaging(root, Date.now());
      const ref = describe(safeName(filename), data);
      const path = join(root, ref.sha256 + "-" + ref.name);
      const existing = lstatSync(path, { throwIfNoEntry: false });
      if (existing && !existing.isFile()) throw failure(3, "Unsafe staging file");
      if (!existing && (usage.bytes + data.length > STAGE_QUOTA || usage.count >= 256))
        throw failure(4, "Staging storage is full");
      atomicWrite(path, data);
      return { ...ref, id: `stage:${ref.sha256}/${ref.name}` };
    });
  } finally {
    release();
  }
}

export function attachmentIds(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length > MAX_ATTACHMENTS ||
    value.some((v) => typeof v !== "string") ||
    new Set(value).size !== value.length
  )
    throw failure(2, `Expected up to ${MAX_ATTACHMENTS} distinct attachment IDs`);
  return value;
}

// Called under the ledger lock. Validate the complete selection before installing any
// immutable files. A retried stage ID resolves to its promoted snapshot after a failed append.
export function snapshotAttachments(
  dir: string,
  project: string,
  ids: string[],
  source: "message" | "shelf",
): Attachment[] {
  const items = attachmentIds(ids).map((id) => {
    if (Buffer.byteLength(basename(id)) > 100) throw failure(2, "Attachment name too long");
    const staged = source === "message" ? STAGED.exec(id) : null;
    const snapshot = SNAPSHOT.exec(id);
    let data: Buffer | null;
    let stageFile: string | null = null;
    if (staged) {
      const leaf = staged[1] + "-" + staged[2];
      const root = projectPath(dir, project);
      const entry = privateBytes(root, [".staging", leaf], FILE_BYTES);
      if (entry && entry.mtime + STAGE_TTL_MS <= Date.now())
        throw failure(2, "Staged attachment expired");
      data = entry?.data ?? shelfBytes(dir, project, "human/att/" + staged[1] + "/" + staged[2]);
      if (entry) stageFile = leaf;
    } else {
      if (source === "message" && !snapshot) throw failure(2, "Invalid attachment ID");
      data = shelfBytes(dir, project, id);
    }
    if (!data) throw failure(2, "Shelf file not found");
    const ref = describe(basename(id), data);
    if ((staged || snapshot) && ref.sha256 !== (staged ?? snapshot)![1])
      throw failure(3, "Attachment digest mismatch");
    return { ref, data, stageFile };
  });
  for (const { ref, data } of items) {
    const existing = shelfBytes(dir, project, ref.id);
    if (existing === null) store(dir, project, "human", ref.id.slice("human/".length), data);
    else if (!existing.equals(data)) throw failure(3, "Attachment digest mismatch");
  }
  const consumed = items.flatMap(({ stageFile }) => (stageFile ? [stageFile] : []));
  if (consumed.length)
    inDirectory(projectPath(dir, project), [".staging"], false, (root) => {
      for (const leaf of consumed) unlinkSync(join(root, leaf));
    });
  return items.map(({ ref }) => ref);
}
