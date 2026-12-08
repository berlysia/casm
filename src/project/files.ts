// casm project stage 2: the file shelf (<project>/files). A thread puts a file there by naming it
// in its committed branch; the supervisor reads the blob with git, so neither an uncommitted file
// nor a symlink in the worktree can pull something from outside it.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { atomicWrite, failure, isMissing } from "../state.ts";
import type { SessionRecord } from "../state.ts";
import { projectPath } from "./store.ts";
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
function ensureDirs(root: string, relative: string): string {
  let current = root;
  for (const part of relative.split("/")) {
    current = join(current, part);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory())
        throw failure(3, `Unsafe shelf directory: ${current}`);
    } catch (error) {
      if (!isMissing(error as NodeJS.ErrnoException)) throw error;
      mkdirSync(current, { mode: 0o700 });
      chmodSync(current, 0o700);
    }
  }
  return current;
}
export function shelfRoot(dir: string, project: string): string {
  return join(projectPath(dir, project), "files");
}
export function readShelfFile(
  dir: string,
  project: string,
  relativePath: string,
): {
  path: string;
  text: string | null;
  bytes: number;
  truncated: boolean;
  binary: boolean;
} | null {
  const [owner = "", ...parts] = relativePath.split("/");
  if ((owner !== "human" && !/^t-[0-9a-f]{8}$/.test(owner)) || shelfPath(parts.join("/")) === null)
    throw failure(2, "Invalid shelf path");

  const file = parts.pop()!;
  let parent = shelfRoot(dir, project);
  let fd: number;
  try {
    // Include the shelf root itself in the directory checks.
    for (const segment of ["", owner, ...parts]) {
      parent = join(parent, segment);
      if (!lstatSync(parent).isDirectory()) throw failure(3, `Unsafe shelf directory: ${parent}`);
    }
    // A FIFO must not block the server before fstat can reject it.
    fd = openSync(
      join(parent, file),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT") return null;
    if (code === "ELOOP" || code === "ENXIO")
      throw failure(3, `Unsafe shelf file: ${relativePath}`);
    throw error;
  }

  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0)
      throw failure(3, `Unsafe shelf file: ${relativePath}`);

    const bytes = stat.size;
    const truncated = bytes > SHELF_READ_LIMIT;
    const buffer = Buffer.allocUnsafe(Math.min(bytes, SHELF_READ_LIMIT));
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    const data = buffer.subarray(0, offset);
    const binary = data.includes(0);
    const text = binary
      ? null
      : truncated
        ? new StringDecoder("utf8").write(data)
        : data.toString("utf8");
    return { path: relativePath, text, bytes, truncated, binary };
  } finally {
    closeSync(fd);
  }
}
function store(
  dir: string,
  project: string,
  owner: string,
  path: string,
  data: Buffer,
): { sha256: string; bytes: number } {
  const root = ensureDirs(projectPath(dir, project), "files");
  const parent = dirname(`${owner}/${path}`);
  ensureDirs(root, parent);
  atomicWrite(join(root, owner, path), data);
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
// Returns the file.put event, or a rejection reason.
export function putFromBranch(
  dir: string,
  record: SessionRecord,
  path: string,
  from: string,
  tainted: boolean,
): NewEvent | string {
  if (record.mode !== "worktree" || record.worktree === null)
    return "file.put needs a worktree thread";
  const target = shelfPath(path);
  const source = shelfPath(from);
  if (target === null || source === null) return "bad path";
  const { repo, branch } = record.worktree;
  const tree = git(repo, ["ls-tree", branch, "--", source]);
  const entry = tree.stdout.toString().trim();
  if (tree.status !== 0 || entry === "") return "not committed on the branch";
  const [mode, type] = entry.split(/\s+/);
  if (type !== "blob" || mode === "120000") return "not a regular file";
  const size = git(repo, ["cat-file", "-s", `${branch}:${source}`]);
  if (size.status !== 0 || Number(size.stdout.toString()) > FILE_BYTES)
    return `over ${FILE_BYTES} bytes`;
  const blob = git(repo, ["cat-file", "blob", `${branch}:${source}`]);
  if (blob.status !== 0) return "cannot read the blob";
  const thread = record.project!.thread;
  const stored = store(dir, record.project!.name, thread, target, blob.stdout);
  return {
    kind: "file.put",
    origin: "agent",
    thread,
    path: `${thread}/${target}`,
    ...stored,
    tainted,
  };
}
export function putByPerson(dir: string, project: string, path: string, src: string): NewEvent {
  const target = shelfPath(path);
  if (target === null) throw failure(2, "Invalid shelf path");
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
export function filesOf(events: Event[], thread: string): string[] {
  return [
    ...new Set(events.filter((e) => e.kind === "file.put" && e.thread === thread).map(shelfPathOf)),
  ];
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
