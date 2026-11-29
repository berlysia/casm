import { spawn, spawnSync } from "node:child_process";
import { closeSync, constants, fchmodSync, openSync, realpathSync, writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getAdapter } from "./adapters/index.ts";
import {
  alwaysTainted,
  ancestorsTainted,
  boardRoot,
  candidates,
  composePrompt,
  handleOf,
  relay,
  RELAY_LIMIT,
  stripCandidates,
  taints,
  workerEnv,
} from "./board.ts";
import type { Adapter, ParsedOutput } from "./adapters/types.ts";
import {
  acquireLock,
  errorMessage,
  failure,
  processStart,
  readRecord,
  rethrow,
  saveRecord,
} from "./state.ts";
import type { SessionRecord } from "./state.ts";

export const cliPath = fileURLToPath(new URL("./cli.ts", import.meta.url));
export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

// Test hooks are durations in milliseconds; unset values retain production defaults.
export function milliseconds(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  if (env[name] === undefined) return fallback;
  const value = Number(env[name]);
  if (!Number.isFinite(value) || value <= 0) throw failure(2, `Invalid ${name}`);
  return value;
}
export function signalGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    if (
      process.platform === "darwin" &&
      (error as NodeJS.ErrnoException).code === "EPERM" &&
      processStart(pid) === null
    )
      return false;
    rethrow(error as Error);
  }
}
export function verifyWrite(adapter: Adapter, cwd: string, env: NodeJS.ProcessEnv): void {
  const git = spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
    shell: false,
    env,
    encoding: "utf8",
  });
  if (git.status !== 0 || realpathSync(cwd) !== realpathSync(git.stdout.trim())) {
    throw failure(5, `--write requires a git worktree root: ${cwd}`);
  }
  const platform = process.platform;
  const verified =
    platform === "linux" || platform === "darwin"
      ? adapter.capabilities.writeConfined[platform].verifiedVersion
      : null;
  if (verified === null) throw failure(5, `--write: 未確認 (${adapter.command}, ${platform})`);
  const version = spawnSync(adapter.command, ["--version"], {
    shell: false,
    env,
    encoding: "utf8",
  });
  const actual =
    version.stdout?.trim() || version.error?.message || version.stderr?.trim() || "unavailable";
  if (version.status !== 0 || actual !== verified)
    throw failure(5, `--write version mismatch: verified=${verified}, actual=${actual}`);
}

export async function launchWorker(
  dir: string,
  record: SessionRecord,
  env: NodeJS.ProcessEnv,
  release: () => void,
): Promise<SessionRecord> {
  const child = spawn(process.execPath, [cliPath, "_worker", dir, record.casmId], {
    shell: false,
    detached: true,
    cwd: record.cwd,
    env: {
      ...env,
      CASM_SELF: record.aliases[0]!,
      CASM_PARENT: record.parent ?? "",
      CASM_DEPTH: String(record.depth),
    },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  try {
    const ready = await new Promise<SessionRecord>((resolve, reject) => {
      const startup = setTimeout(() => reject(failure(1, "Worker startup timed out")), 5000);
      child.once("error", (error) => {
        clearTimeout(startup);
        reject(error);
      });
      child.once("exit", (code, signal) => {
        clearTimeout(startup);
        reject(failure(1, `Worker exited before ready: ${code ?? signal}`));
      });
      child.once(
        "message",
        (message: {
          ready?: boolean;
          record?: SessionRecord;
          error?: string;
          exitCode?: number;
        }) => {
          clearTimeout(startup);
          if (message.ready && message.record) resolve(message.record);
          else reject(failure(message.exitCode ?? 1, message.error ?? "Worker startup failed"));
        },
      );
      release();
      child.send({ go: true });
    });
    child.unref();
    if (child.connected) child.disconnect();
    return ready;
  } catch (error) {
    if (child.pid !== undefined) signalGroup(child.pid, "SIGKILL");
    release();
    saveRecord(dir, { ...record, status: "failed", reason: errorMessage(error as Error) });
    rethrow(error as Error);
  }
}

function privateOutput(path: string): number {
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
    0o600,
  );
  fchmodSync(fd, 0o600);
  return fd;
}
export async function worker(dir: string, id: string): Promise<void> {
  let record = readRecord(dir, id);
  let release: () => void;
  const startupDeadline = Date.now() + 4000;
  for (;;) {
    try {
      release = acquireLock(dir, record.aliases[0]!);
      break;
    } catch (error) {
      if ((error as { exitCode?: number }).exitCode !== 4 || Date.now() >= startupDeadline)
        rethrow(error as Error);
      await sleep(5);
    }
  }
  record = { ...record, pid: process.pid, processStart: processStart(process.pid) };
  saveRecord(dir, record);
  const adapter = getAdapter(record.agent);
  const out = privateOutput(record.outputFile);
  const err = privateOutput(record.errorFile);
  let output = "";
  let stderr = "";
  let finished = false;
  let timedOut = false;
  const grace = milliseconds(process.env, "CASM_KILL_GRACE_MS", 5000);
  const timeout = milliseconds(process.env, "CASM_WORKER_TIMEOUT_MS", record.timeout * 1000);
  const board = record.board;
  const boardActive = board !== null && board.access !== "none" && board.id !== null;
  const prompt = composePrompt(record, process.env);
  if (boardActive) saveRecord(dir, record);
  const root = boardRoot(process.env);
  let relays: Promise<void> = Promise.resolve();
  let attempts = 0;
  let pending = "";
  const child = spawn(
    adapter.command,
    adapter.argv({
      prompt,
      write: record.write,
      nativeId: record.resume ? record.nativeId : null,
      model: record.model,
    }),
    {
      shell: false,
      cwd: record.cwd,
      env: workerEnv(process.env, board),
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const rememberId = (nativeId: string | null): void => {
    if (nativeId === null || nativeId === record.nativeId) return;
    record.nativeId = nativeId;
    const alias = `${record.agent}:${nativeId}`;
    if (!record.aliases.includes(alias)) record.aliases.push(alias);
    saveRecord(dir, record);
  };
  // Lines are read in output order, so a tool_use seen before a candidate taints that candidate.
  const onLine = (line: string): void => {
    if (!boardActive || line.trim() === "") return;
    let event;
    try {
      event = adapter.events(line);
    } catch (error) {
      if (error instanceof SyntaxError) return;
      rethrow(error as Error);
    }
    rememberId(event.nativeId);
    if (!board.tainted && !alwaysTainted(record.agent) && taints(event, root)) {
      board.tainted = true;
      saveRecord(dir, record);
    }
    for (const text of event.texts)
      for (const candidate of candidates(text)) {
        if (candidate === null || ++attempts > RELAY_LIMIT) {
          board.rejected += 1;
          if (candidate !== null) board.reason = `more than ${RELAY_LIMIT} lines in one turn`;
          continue;
        }
        const tainted =
          board.tainted || alwaysTainted(record.agent) || ancestorsTainted(dir, record);
        const handle = handleOf(record);
        relays = relays.then(async () => {
          if (finished) return;
          const outcome = await relay(process.env, record, handle, tainted, candidate);
          if (finished) return;
          if (outcome.ok) board.written += 1;
          else {
            board.rejected += 1;
            board.reason = outcome.reason;
          }
        });
      }
  };
  const finish = (exitCode: number | null, forcedReason: string | null): void => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    let parsed: ParsedOutput;
    try {
      parsed = adapter.parse(output, exitCode, record.resume ? record.nativeId : null);
    } catch (error) {
      parsed = {
        nativeId: null,
        result: null,
        status: "failed",
        reason: `Invalid CLI output: ${errorMessage(error as Error)}`,
      };
    }
    rememberId(parsed.nativeId);
    record.status = forcedReason === null ? parsed.status : "failed";
    record.result =
      boardActive && parsed.result !== null ? stripCandidates(parsed.result) : parsed.result;
    record.reason =
      forcedReason ?? (record.status === "failed" ? stderr.slice(-2000) || parsed.reason : null);
    record.turns.push({ status: record.status, result: record.result, reason: record.reason });
    saveRecord(dir, record);
    closeSync(out);
    closeSync(err);
    release();
  };
  process.on("SIGTERM", () => {
    if (!timedOut) process.exit(143);
  });
  const timer = setTimeout(() => {
    timedOut = true;
    signalGroup(process.pid, "SIGTERM");
    setTimeout(() => {
      finish(null, record.write ? "timeout; partial changes remain in worktree" : "timeout");
      signalGroup(process.pid, "SIGKILL");
    }, grace);
  }, timeout);
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (data: string) => {
    output += data;
    writeSync(out, data);
    pending += data;
    const lines = pending.split("\n");
    pending = lines.pop()!;
    for (const line of lines) onLine(line);
    if (record.agent === "codex") {
      const complete = output.slice(0, output.lastIndexOf("\n") + 1);
      try {
        rememberId(adapter.parse(complete, 0).nativeId);
      } catch (error) {
        // Preserve malformed output for the final parser, without losing the worker.
        if (!(error instanceof SyntaxError)) rethrow(error as Error);
      }
    }
  });
  child.stderr.on("data", (data: string) => {
    stderr = (stderr + data).slice(-2000);
    writeSync(err, data);
  });
  child.once("error", (error) => finish(null, error.message));
  child.once("close", (code) => {
    if (pending !== "") onLine(pending);
    pending = "";
    // Wait for queued relays so the saved counts include them; a timeout finishes without them.
    void relays.then(() => {
      if (!timedOut) finish(code, null);
    });
  });
  process.send?.({ ready: true, record });
}
