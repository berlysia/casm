import type { Limits } from "./scheduler.ts";
import type { SshState } from "./types.ts";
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
function units(target: Target) {
  return ["casm-" + target, "pedum-" + target];
}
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

function hashFiles(root: string, paths: string[], hash = createHash("sha256")) {
  for (const path of paths)
    hash.update(relative(root, path)).update("\0").update(digest(path)).update("\0");
  return hash;
}

export function webStaticHash(root = source): string {
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      return entry.isDirectory() ? files(path) : [path];
    });
  const paths = [
    ...files(join(root, "project/web/client")).toSorted(),
    ...files(join(root, "project/web/static")).toSorted(),
    join(root, "project/thread-state.ts"),
    join(root, "project/types.ts"),
    join(root, "project/web/build.ts"),
    join(root, "../pnpm-lock.yaml"),
    join(root, "../package.json"),
    join(root, "../tsconfig.json"),
  ];
  return hashFiles(root, paths).digest("hex");
}

export function versions(root = source) {
  const ts = (sub: string) =>
    readdirSync(join(root, sub))
      .filter((name) => name.endsWith(".ts"))
      .toSorted()
      .map((name) => join(root, sub, name));
  const workers = ts(".");
  const project = ts("project");
  const hubLoop = join(root, "project/hub.ts");
  const terminalWatch = join(root, "project/watch.ts");
  const shared = hashFiles(root, [...workers, ...ts("adapters")]);
  return {
    staticHash: webStaticHash(root),
    hubCodeHash: hashFiles(root, project, shared.copy()).digest("hex"),
    webCodeHash: hashFiles(
      root,
      [
        ...project.filter((path) => path !== hubLoop && path !== terminalWatch),
        ...ts("project/web"),
      ],
      shared,
    ).digest("hex"),
  };
}

type Runtime = Partial<Limits> & {
  target: Target;
  deliveryHold?: boolean;
  sshWait?: SshRuntime;
  pid: number;
  processStart: string;
  generation: string;
  bootCodeHash: string;
  gitHead: string | null;
  startedAt: string;
  managed: boolean;
  // The unit or launchd label that runs it, when managed (casm upgrade restarts it there).
  service?: string;
  argv: string[];
  cwd: string;
};

export type SshRuntime = { state: SshState; operations: Record<string, string[]> };

export function setHubSsh(dir: string, wait: SshRuntime | null) {
  const runtime = hubRuntime(dir);
  if (runtime?.pid !== process.pid) return;
  if (wait) runtime.sshWait = wait;
  else delete runtime.sshWait;
  write(dir, "hub", runtime);
}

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

export function hubRuntime(dir: string) {
  return live(dir, "hub");
}

export function requireHoldSupport(dir: string) {
  const hub = hubRuntime(dir);
  if (hub ? !hub.deliveryHold : keyedLockHeld(dir, "casm-hub"))
    throw failure(4, "納品前確認に対応する hub を確認できません。hub を更新して再起動してください");
}

export function systemStatus(dir: string, root = source) {
  const hashes = versions(root);
  const status = (target: Target) => {
    const record = live(dir, target);
    const current = hashes[`${target}CodeHash`];
    return {
      running: record !== null,
      restarting: !!pending(dir, target)?.requested,
      generation: record?.generation ?? null,
      bootCodeHash: record?.bootCodeHash ?? null,
      currentCodeHash: current,
      updateAvailable: record !== null && record.bootCodeHash !== current,
      gitHead: record?.gitHead ?? null,
      managed: record?.managed ?? false,
    };
  };
  return {
    staticHash: hashes.staticHash,
    upgrading: keyedLockHeld(dir, "upgrade"),
    web: status("web"),
    hub: status("hub"),
  };
}

type Operation = {
  opId: string;
  target: Target;
  state: "pending" | "done" | "failed";
  error?: string;
  generation: string;
  successor?: string;
  deadline: number;
  requested: boolean;
};
const operationId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
function operation(dir: string, opId: string, checkDeadline = true) {
  if (!operationId.test(opId)) return null;
  const op = read<Operation>(dir, "op-" + opId);
  if (checkDeadline && op?.state === "pending" && Date.now() >= op.deadline)
    return { ...op, state: "failed" as const, error: "Timed out waiting for the new generation" };
  return op;
}
export function restartStatus(dir: string, id: string) {
  const op = operation(dir, id);
  if (!op) return null;
  const { opId, target, state, error } = op;
  return { opId, target, state, ...(error ? { error } : {}) };
}
export function restartConfirmed(dir: string, id: string, target: Target, root = source) {
  const op = operation(dir, id);
  const service = systemStatus(dir, root)[target];
  return (
    op?.state === "done" &&
    op.target === target &&
    service.running &&
    service.generation !== op.generation &&
    service.generation === op.successor &&
    !service.updateAvailable
  );
}
export function pending(dir: string, target: Target, checkDeadline = true) {
  const id = read<string>(dir, "restart-" + target);
  const op = id && operation(dir, id, checkDeadline);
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

export function registerRuntime(
  dir: string,
  target: Target,
  env = process.env,
  extra: Partial<Limits> = {},
) {
  const start = processStart(process.pid);
  if (!start) throw failure(3, "Cannot identify runtime process");
  const record: Runtime = {
    target,
    ...extra,
    ...(target === "hub" && { deliveryHold: true }),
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
  if (record.managed) {
    const service = process.platform === "darwin" ? env.XPC_SERVICE_NAME : unitOf(process.pid);
    if (service) record.service = service;
  }
  locked(dir, target, () => {
    if (live(dir, target)) throw failure(4, target + " is already running");
    write(dir, target, record);
    const op = pending(dir, target);
    if (op?.requested)
      write(dir, "op-" + op.opId, { ...op, state: "done", successor: record.generation });
  });
  // Called once listeners and service locks have been released. The replacement inherits
  // the service's environment, working directory and Node options, even for a Web-initiated restart.
  // Returns true when a service manager should start the next generation: the caller then exits
  // with RELAUNCH_EXIT, because systemd (Restart=on-failure) and launchd (KeepAlive
  // SuccessfulExit=false) leave a process that exited 0 stopped.
  return (): boolean =>
    locked(dir, target, () => {
      if (read<Runtime>(dir, target)?.generation !== record.generation) return false;
      unlinkSync(pathFor(dir, target));
      // A slow drain may outlast the caller's wait. The owner already received
      // SIGTERM and must still hand off this exact request, even after timeout.
      const op = pending(dir, target, false);
      if (!op?.requested || op.generation !== record.generation) return false;
      if (record.managed) return true;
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
      return false;
    });
}

// EX_TEMPFAIL: not a clean stop, so the service manager starts the process again.
export const RELAUNCH_EXIT = 75;

// The systemd unit a Linux process runs in, from its cgroup path
// (".../user@1000.service/app.slice/casm-hub.service" -> "casm-hub.service").
export function unitOf(
  pid: number,
  readCgroup = (p: number) => readFileSync(`/proc/${p}/cgroup`, "utf8"),
) {
  let text: string;
  try {
    text = readCgroup(pid);
  } catch {
    return null;
  }
  for (const line of text.split("\n")) {
    const name = line.split(":").slice(2).join(":").split("/").at(-1) ?? "";
    if (name.endsWith(".service") && !name.startsWith("user@")) return name;
  }
  return null;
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
      throw failure(4, "再起動の対象が変わりました。状態を確認して再試行してください");
    if (pending(dir, target)) throw failure(4, "すでに再起動中です");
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
          throw new Error("再起動の対象が変わりました。状態を確認して再試行してください");
        write(dir, "op-" + opId, { ...op, requested: true });
        process.kill(current.pid, "SIGTERM");
      } catch (error) {
        write(dir, "op-" + opId, { ...op, state: "failed", error: (error as Error).message });
      }
    });
  }
  return { mode: record.managed ? ("managed" as const) : ("handoff" as const), dispatch };
}
export type Restarted =
  | { target: Target; state: "stopped" | "current"; generation: string | null }
  | {
      target: Target;
      state: "restarted";
      via: "systemd" | "launchd" | "handoff";
      generation: string;
    };
type Exec = (command: string, args: string[]) => { status: number | null; stderr: string };
const execIn =
  (env: NodeJS.ProcessEnv): Exec =>
  (command, args) => {
    const result = spawnSync(command, args, { env, encoding: "utf8" });
    return { status: result.status, stderr: result.error?.message ?? result.stderr ?? "" };
  };

// Restart a running web or hub on the code now in this clone. A service-managed process is
// restarted through its manager (systemctl --user restart / launchctl kickstart -k), which works
// whatever casm version it runs; one started by hand hands over to a replacement it spawns.
// Running turns survive a hub restart: workers run detached (in their own scope under systemd)
// and the hub drains an in-flight wake before it exits.
export async function serviceRestart(
  dir: string,
  target: Target,
  options: { onlyIfStale?: boolean; timeoutMs?: number; run?: Exec; env?: NodeJS.ProcessEnv } = {},
): Promise<Restarted> {
  const run = options.run ?? execIn(options.env ?? process.env);
  const record = live(dir, target);
  if (!record) {
    // A web or hub from before runtime records (casm#43) leaves none; under the usual
    // systemd unit name it is still restarted, so the first upgrade moves it onto new code.
    const unit =
      process.platform === "linux" &&
      units(target)
        .map((name) => name + ".service")
        .find((name) => run("systemctl", ["--user", "is-active", "--quiet", name]).status === 0);
    if (!unit) return { target, state: "stopped", generation: null };
    return managerRestart(dir, target, null, unit, run, options.timeoutMs);
  }
  if (options.onlyIfStale && !systemStatus(dir)[target].updateAvailable)
    return { target, state: "current", generation: record.generation };
  if (!record.managed) {
    await restart(dir, target);
    return {
      target,
      state: "restarted",
      via: "handoff",
      generation: live(dir, target)!.generation,
    };
  }
  const service = record.service ?? (process.platform === "linux" ? unitOf(record.pid) : null);
  if (!service)
    throw failure(
      4,
      `${target} runs under a service manager whose unit casm cannot name; restart it there`,
    );
  return managerRestart(dir, target, record.generation, service, run, options.timeoutMs);
}

// The launchd domain a launch agent is loaded in. The gui domain exists only while someone is
// logged in at the screen, so a Mac used over SSH runs its agents in the user domain. Asked of
// launchd rather than kept in the runtime record, which a hub from an older casm wrote without it.
function launchdDomain(uid: number, service: string, run: Exec): string {
  const loaded = ["gui", "user"].find(
    (kind) => run("launchctl", ["print", `${kind}/${uid}/${service}`]).status === 0,
  );
  return `${loaded ?? "gui"}/${uid}`;
}

async function managerRestart(
  dir: string,
  target: Target,
  generation: string | null,
  service: string,
  run: Exec,
  timeoutMs = 30_000,
): Promise<Restarted> {
  const via = process.platform === "darwin" ? "launchd" : "systemd";
  const uid = process.getuid?.() ?? 0;
  const [command, args]: [string, string[]] =
    via === "launchd"
      ? ["launchctl", ["kickstart", "-k", `${launchdDomain(uid, service, run)}/${service}`]]
      : ["systemctl", ["--user", "restart", service]];
  const result = run(command, args);
  if (result.status !== 0)
    throw failure(4, `${command} ${args.join(" ")} failed: ${result.stderr.trim()}`);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const next = live(dir, target);
    if (next && next.generation !== generation)
      return { target, state: "restarted", via, generation: next.generation };
    if (Date.now() >= deadline)
      throw failure(4, `${target} did not come back after ${command}; check ${service}`);
    await delay(200);
  }
}

export async function restart(
  dir: string,
  target: Target,
  generation = live(dir, target)?.generation ?? null,
) {
  const id = randomUUID();
  prepareRestart(dir, target, generation, id).dispatch();
  for (;;) {
    const op = restartStatus(dir, id)!;
    if (op.state === "failed") throw failure(4, op.error!);
    if (op.state === "done") return op;
    await delay(100);
  }
}

const execute = promisify(execFile);

export function detachedHubEnv(dir: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = { ...env, XDG_STATE_HOME: dirname(resolve(dir)) };
  if (stateDirectory(child) !== resolve(dir))
    throw failure(4, "hub の起動先を確認できませんでした");
  delete child.INVOCATION_ID;
  delete child.NOTIFY_SOCKET;
  delete child.XPC_SERVICE_NAME;
  return child;
}

export async function startHub(dir: string, env = process.env): Promise<void> {
  const detachedEnv = detachedHubEnv(dir, env);
  const release = acquireKeyedLock(dir, "start-hub", { attempts: 1 });
  try {
    if (live(dir, "hub") || keyedLockHeld(dir, "casm-hub") || pending(dir, "hub"))
      throw failure(4, "hub は起動中です");

    // The web process can be managed independently. Ask about the hub unit itself.
    let unit;
    if (process.platform === "linux") {
      for (const name of units("hub")) {
        const load = await execute(
          "systemctl",
          ["--user", "show", "--property=LoadState", "--value", name],
          { env, timeout: 3000 },
        ).then(
          ({ stdout }) => stdout.trim(),
          () => "",
        );
        if (load && load !== "not-found") {
          unit = name;
          break;
        }
      }
    }
    let child;
    if (unit) {
      await execute("systemctl", ["--user", "start", unit], { env, timeout: 20_000 }).catch(() => {
        throw failure(4, "hub のサービスを起動できませんでした");
      });
    } else {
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
