// Registration and delivery share the same path checks. Never pass a checked
// path to another reader: return only bytes read through the checked descriptor.
import { createHash } from "node:crypto";
import fs, { constants, type BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { HIDDEN_HOME_PATHS, hiddenStateDir } from "../sandbox.ts";

const FILE_BYTES = 8 * 1024 * 1024;
const sensitive =
  /(?:credential|password|secret|token|private[-_]?key|id_(?:rsa|dsa|ecdsa|ed25519)|(?:^|[_. -])(?:ssh|aws|gnupg|kube|kubeconfig|env|envrc|htpasswd|htdigest|apikeys?|pgpass|pypirc|auth|key|pem|p12|pfx|jks|netrc|npmrc|gpg|cookies?|keychains?)(?:$|[_. -]))/i;

export function sensitiveReadPath(path: string): boolean {
  return path.split("/").some((part) => part.toLowerCase() === ".git" || sensitive.test(part));
}

function canonical(path: string) {
  try {
    return fs.realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function within(path: string, root: string) {
  return root === "/" || path === root || path.startsWith(root + "/");
}

function comparable(path: string) {
  return process.platform === "darwin" ? path.normalize("NFD").toLowerCase() : path;
}

function forbidden(dir: string, root: string) {
  const home = canonical(homedir());
  const candidate = comparable(root);
  if (within(comparable(home), candidate) || dirname(candidate) === comparable(home)) return true;
  const runtime = process.env.XDG_RUNTIME_DIR;
  const state = canonical(dir);
  const hidden = [
    state,
    ...hiddenStateDir(home, state),
    ...HIDDEN_HOME_PATHS.map((path) => join(home, path)),
    join(home, "Library/Keychains"),
    join(home, "Library/Cookies"),
    join(home, "Library/Application Support/1Password"),
    ...(runtime ? [canonical(runtime)] : []),
  ];
  return hidden.some((path) => {
    const blocked = comparable(path);
    return within(candidate, blocked) || within(blocked, candidate);
  });
}

type Checked =
  | { data: Buffer; digest: string; problem?: never }
  | { problem: string; data?: never; digest?: never };

const unsafe = "資料が存在しないか、リンクを含むなど安全に開けないパスです。";
const changed = "読み取り中に資料が変わりました。";

function ordinary(path: string) {
  return (
    path.split("/").every((part) => part && part !== "." && part !== "..") &&
    !/[\\\p{Cc}]/u.test(path)
  );
}

type Opened = { fd: number; path: string; stat: BigIntStats };

function unchanged(opened: Opened[], root: string) {
  for (const { fd, path, stat } of opened) {
    const current = fs.lstatSync(path, { bigint: true });
    if (
      fs.realpathSync.native(path) !== path ||
      current.dev !== stat.dev ||
      current.ino !== stat.ino
    )
      return false;
    const after = fs.fstatSync(fd, { bigint: true });
    if (stat.mode !== after.mode || stat.uid !== after.uid) return false;
    if (
      within(path, root) &&
      (stat.size !== after.size || stat.mtimeNs !== after.mtimeNs || stat.ctimeNs !== after.ctimeNs)
    )
      return false;
  }
  return true;
}

// A null file validates the directory alone. The outbox is a separate trust
// boundary: the supervisor supplies its worktree, never a worker-selected root.
function inspect(dir: string | null, root: string, file: string | null): Checked | null {
  if (
    typeof root !== "string" ||
    !root.startsWith("/") ||
    !ordinary(root.slice(1)) ||
    (file !== null && !ordinary(file))
  )
    return { problem: unsafe };
  if (
    (dir !== null && (sensitiveReadPath(root) || forbidden(dir, root))) ||
    (file !== null && sensitiveReadPath(file))
  )
    return { problem: "状態領域や鍵、資格情報に関係するパスは渡せません。" };

  const fds: number[] = [];
  try {
    const opened: Opened[] = [];
    const target = file === null ? root : join(root, file);
    const uid = BigInt(process.getuid!());
    let parent = "/";
    let path = "/";
    for (const part of target.slice(1).split("/")) {
      path = join(path, part);
      const leaf = file !== null && path === target;
      const fd = fs.openSync(
        join(parent, part),
        constants.O_RDONLY |
          constants.O_NOFOLLOW |
          (leaf ? constants.O_NONBLOCK : constants.O_DIRECTORY),
      );
      fds.push(fd);
      const stat = fs.fstatSync(fd, { bigint: true });
      opened.push({ fd, path, stat });
      // System ancestors such as /Users and the sticky /tmp are trusted only
      // above the user-owned root. No such exception applies inside the grant.
      const system = !within(path, root) && stat.uid === 0n;
      if (
        (!system && stat.uid !== uid) ||
        ((stat.mode & 0o022n) !== 0n && !(system && stat.mode & 0o1000n))
      )
        return { problem: "本人以外が所有または変更できるパスです。" };
      if (leaf && (!stat.isFile() || stat.nlink !== 1n))
        return { problem: "本人所有の単独の通常ファイルに限ります。" };
      parent = process.platform === "linux" ? "/proc/self/fd/" + fd : path;
    }
    // On macOS openSync lacks openat. Check the absolute name against every
    // pinned component both before and after the read, also on Linux.
    if (!unchanged(opened, root)) return { problem: changed };
    if (file === null) return null;
    const { fd, stat } = opened.at(-1)!;
    if (stat.size > BigInt(FILE_BYTES)) return { problem: "資料が8 MiBを超えています。" };
    const data = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < data.length) {
      const count = fs.readSync(fd, data, offset, data.length - offset, null);
      if (!count) return { problem: changed };
      offset += count;
    }
    if (!unchanged(opened, root)) return { problem: changed };
    if (
      /-----BEGIN [^-]*PRIVATE KEY(?: BLOCK)?-----|PuTTY-User-Key-File-\d+:/i.test(
        data.toString("latin1"),
      )
    )
      return { problem: "秘密鍵を含む資料は渡せません。" };
    return { data, digest: createHash("sha256").update(data).digest("hex") };
  } catch {
    return { problem: unsafe };
  } finally {
    for (const fd of fds) fs.closeSync(fd);
  }
}

export function validateReadRoot(dir: string, root: string): string | null {
  return inspect(dir, root, null)?.problem ?? null;
}

export function inspectReadFile(dir: string, root: string, path: string): Checked {
  return inspect(dir, root, path)!;
}

export function inspectOutboxFile(root: string, path: string): Checked {
  if (!path.startsWith(".casm-outbox/")) return { problem: unsafe };
  return inspect(null, root, path)!;
}
