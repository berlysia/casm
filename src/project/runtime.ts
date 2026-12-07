// Runtime identity, source versions and generation-bound restarts shared by the CLI and Web.
import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { cliPath } from "../proc.ts";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  acquireKeyedLock,
  atomicWrite,
  ensurePrivateSubdir,
  failure,
  isMissing,
  keyedLockHeld,
  privateRead,
  processMatches,
  processStart,
  stateDirectory,
} from "../state.ts";

export type Target = "web" | "hub";
const source = fileURLToPath(new URL("../", import.meta.url));
const digests = new Map<string, { stamp: string; digest: string }>();

function digest(path: string): string {
  try {
    const stat = statSync(path, { bigint: true });
    const stamp = `${stat.ino}/${stat.size}/${stat.mtimeNs}`;
    const old = digests.get(path);
    if (old?.stamp === stamp) return old.digest;
    const hash = createHash("sha256").update(readFileSync(path)).digest("hex");
    digests.set(path, { stamp, digest: hash });
    return hash;
  } catch (error) {
    if (!isMissing(error as NodeJS.ErrnoException)) throw error;
    digests.delete(path);
    return "missing";
  }
}

export function versions(root = source) {
  const ts = (sub: string) =>
    readdirSync(join(root, sub))
      .filter((name) => name.endsWith(".ts"))
      .toSorted()
      .map((name) => join(root, sub, name));
  const workers = [
    "cli",
    "envelope",
    "handle",
    "board",
    "cloud",
    "proc",
    "profile",
    "run",
    "sandbox",
    "state",
    "worktree",
  ].map((name) => join(root, name + ".ts"));
  const project = ts("project");
  const hubLoop = join(root, "project/hub.ts");
  const terminalWatch = join(root, "project/watch.ts");
  const group = (paths: string[], hash = createHash("sha256")) => {
    for (const path of paths)
      hash.update(relative(root, path)).update("\0").update(digest(path)).update("\0");
    return hash;
  };
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      return entry.isDirectory() ? files(path) : [path];
    });
  const assets = group([
    ...files(join(root, "project/web/client")).toSorted(),
    ...files(join(root, "project/web/static")).toSorted(),
    join(root, "project/thread-state.ts"),
    join(root, "../pnpm-lock.yaml"),
    join(root, "../package.json"),
    join(root, "../tsconfig.json"),
  ]);
  const shared = group([...workers, ...ts("adapters")]);
  return {
    staticHash: assets.digest("hex"),
    hubCodeHash: group(project, shared.copy()).digest("hex"),
    webCodeHash: group(
      [
        ...project.filter((path) => path !== hubLoop && path !== terminalWatch),
        ...ts("project/web"),
      ],
      shared,
    ).digest("hex"),
  };
}

type Runtime = {
  target: Target;
  pid: number;
  processStart: string;
  generation: string;
  bootCodeHash: string;
  gitHead: string | null;
  startedAt: string;
  managed: boolean;
  argv: string[];
  cwd: string;
};

function pathFor(dir: string, name: string) {
  return join(ensurePrivateSubdir(dir, "runtime"), name + ".json");
}
function read<T>(dir: string, name: string): T | null {
  try {
    return JSON.parse(privateRead(pathFor(dir, name))) as T;
  } catch (error) {
    if (!isMissing(error as NodeJS.ErrnoException)) throw error;
    return null;
  }
}
function write(dir: string, name: string, value: unknown) {
  atomicWrite(pathFor(dir, name), JSON.stringify(value) + "\n");
}
function live(dir: string, target: Target) {
  const record = read<Runtime>(dir, target);
  return record?.target === target && processMatches(record.pid, record.processStart)
    ? record
    : null;
}

export function systemStatus(dir: string, root = source) {
  const hashes = versions(root);
  const status = (target: Target) => {
    const record = live(dir, target);
    const current = hashes[`${target}CodeHash`];
    return {
      running: record !== null,
      generation: record?.generation ?? null,
      bootCodeHash: record?.bootCodeHash ?? null,
      currentCodeHash: current,
      updateAvailable: record !== null && record.bootCodeHash !== current,
      gitHead: record?.gitHead ?? null,
      managed: record?.managed ?? false,
    };
  };
  return { staticHash: hashes.staticHash, web: status("web"), hub: status("hub") };
}

type Operation = {
  opId: string;
  target: Target;
  state: "pending" | "done" | "failed";
  error?: string;
  generation: string;
  deadline: number;
  requested: boolean;
};
const operationId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
function operation(dir: string, opId: string) {
  if (!operationId.test(opId)) return null;
  const op = read<Operation>(dir, "op-" + opId);
  if (op?.state === "pending" && Date.now() >= op.deadline)
    return { ...op, state: "failed" as const, error: "Timed out waiting for the new generation" };
  return op;
}
export function restartStatus(dir: string, id: string) {
  const op = operation(dir, id);
  if (!op) return null;
  const { opId, target, state, error } = op;
  return { opId, target, state, ...(error ? { error } : {}) };
}
function pending(dir: string, target: Target) {
  const id = read<string>(dir, "restart-" + target);
  const op = id && operation(dir, id);
  return op && op.state === "pending" ? op : null;
}
function locked<T>(dir: string, target: Target, fn: () => T): T {
  const release = acquireKeyedLock(dir, "restart-" + target);
  try {
    return fn();
  } finally {
    release();
  }
}

export function registerRuntime(dir: string, target: Target, env = process.env) {
  const start = processStart(process.pid);
  if (!start) throw failure(3, "Cannot identify runtime process");
  const record: Runtime = {
    target,
    pid: process.pid,
    processStart: start,
    generation: randomUUID(),
    bootCodeHash: versions()[`${target}CodeHash`],
    gitHead:
      spawnSync("git", ["rev-parse", "--short", "HEAD"], {
        cwd: source,
        encoding: "utf8",
      }).stdout?.trim() || null,
    startedAt: new Date().toISOString(),
    managed:
      (process.platform === "linux" && !!(env.INVOCATION_ID || env.NOTIFY_SOCKET)) ||
      (process.platform === "darwin" && !!env.XPC_SERVICE_NAME && env.XPC_SERVICE_NAME !== "0"),
    argv: [...process.execArgv, ...process.argv.slice(1)],
    cwd: process.cwd(),
  };
  locked(dir, target, () => {
    if (live(dir, target)) throw failure(4, target + " is already running");
    write(dir, target, record);
    const op = pending(dir, target);
    if (op?.requested) write(dir, "op-" + op.opId, { ...op, state: "done" });
  });
  // Called once listeners and service locks have been released. The replacement inherits
  // the service's environment, working directory and Node options, even for a Web-initiated restart.
  return () =>
    locked(dir, target, () => {
      if (read<Runtime>(dir, target)?.generation !== record.generation) return;
      unlinkSync(pathFor(dir, target));
      const op = pending(dir, target);
      if (!op?.requested || op.generation !== record.generation || record.managed) return;
      const fail = (error: Error) =>
        write(dir, "op-" + op.opId, { ...op, state: "failed", error: error.message });
      try {
        const child = spawn(process.execPath, record.argv, {
          cwd: record.cwd,
          env,
          detached: true,
          stdio: "ignore",
        });
        child.once("error", fail);
        child.unref();
      } catch (error) {
        fail(error as Error);
      }
    });
}

// Reserve before replying. Only the finish callback arms the request and signals its exact owner.
export function prepareRestart(
  dir: string,
  target: Target,
  generation: string | null,
  opId: string,
) {
  if (!operationId.test(opId)) throw failure(2, "Invalid operation ID");
  const record = locked(dir, target, () => {
    const current = live(dir, target);
    if (!current || current.generation !== generation)
      throw failure(4, target + " generation changed or stopped");
    if (pending(dir, target)) throw failure(4, target + " restart already pending");
    const op: Operation = {
      opId,
      target,
      generation: current.generation,
      state: "pending",
      requested: false,
      deadline: Date.now() + 30_000,
    };
    write(dir, "op-" + opId, op);
    write(dir, "restart-" + target, opId);
    return current;
  });
  function dispatch(aborted = false) {
    locked(dir, target, () => {
      const op = pending(dir, target);
      if (op?.opId !== opId || op.requested) return;
      try {
        if (aborted) throw new Error("Response closed before restart");
        const current = live(dir, target);
        if (
          !current ||
          current.generation !== generation ||
          current.pid !== record.pid ||
          current.processStart !== record.processStart
        )
          throw new Error("Runtime generation changed");
        write(dir, "op-" + opId, { ...op, requested: true });
        process.kill(current.pid, "SIGTERM");
      } catch (error) {
        write(dir, "op-" + opId, { ...op, state: "failed", error: (error as Error).message });
      }
    });
  }
  return { mode: record.managed ? ("managed" as const) : ("handoff" as const), dispatch };
}
export async function restart(dir: string, target: Target) {
  const id = randomUUID();
  prepareRestart(dir, target, live(dir, target)?.generation ?? null, id).dispatch();
  for (;;) {
    const op = restartStatus(dir, id)!;
    if (op.state === "failed") throw failure(4, op.error!);
    if (op.state === "done") return op;
    await delay(100);
  }
}

const execute = promisify(execFile);

export async function startHub(dir: string, env = process.env): Promise<void> {
  const release = acquireKeyedLock(dir, "start-hub", { attempts: 1 });
  try {
    if (live(dir, "hub") || keyedLockHeld(dir, "casm-hub") || pending(dir, "hub"))
      throw failure(4, "hub は起動中です");

    // The web process can be managed independently. Ask about the hub unit itself.
    const load =
      process.platform === "linux"
        ? await execute(
            "systemctl",
            ["--user", "show", "--property=LoadState", "--value", "casm-hub"],
            { env, timeout: 3000 },
          ).then(
            ({ stdout }) => stdout.trim(),
            () => "",
          )
        : "";
    let child;
    if (load && load !== "not-found") {
      await execute("systemctl", ["--user", "start", "casm-hub"], { env, timeout: 20_000 }).catch(
        () => {
          throw failure(4, "hub のサービスを起動できませんでした");
        },
      );
    } else {
      const detachedEnv: NodeJS.ProcessEnv = { ...env, XDG_STATE_HOME: dirname(resolve(dir)) };
      if (stateDirectory(detachedEnv) !== resolve(dir))
        throw failure(4, "hub の起動先を確認できませんでした");
      delete detachedEnv.INVOCATION_ID;
      delete detachedEnv.NOTIFY_SOCKET;
      delete detachedEnv.XPC_SERVICE_NAME;
      child = spawn(process.execPath, [cliPath, "hub", "run"], {
        env: detachedEnv,
        detached: true,
        stdio: "ignore",
      });
      await once(child, "spawn");
      child.unref();
    }
    const deadline = Date.now() + 30_000;
    while (!live(dir, "hub")) {
      if (child && (child.exitCode !== null || child.signalCode !== null))
        throw failure(4, "hub が起動中に停止しました");
      if (Date.now() >= deadline) throw failure(4, "hub の起動を確認できませんでした");
      await delay(100);
    }
  } finally {
    release();
  }
}
