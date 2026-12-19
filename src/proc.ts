import { normalizeEnv, projectTainted, requestEnv, setPair } from "./env.ts";
import { publication, fallbackSubject } from "./project/change-message.ts";
import { createInterface } from "node:readline";
import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAdapter } from "./adapters/index.ts";
import {
  alwaysTainted,
  ancestorsTainted,
  candidates,
  collectTaint,
  composePrompt,
  handleOf,
  relay,
  RELAY_LIMIT,
  stripCandidates,
  taints,
  workerEnv,
} from "./board.ts";
import type { TaintBasis } from "./board.ts";
import type { Adapter, ParsedOutput } from "./adapters/types.ts";
import {
  acquireLock,
  errorMessage,
  failure,
  firstLineOfPrompt,
  hashPrompt,
  processStart,
  readRecord,
  rethrow,
  saveRecord,
} from "./state.ts";
import type { SessionRecord } from "./state.ts";
import {
  agyEnv,
  prepareAgyStateDir,
  prepareCodexHome,
  prepareOpencodeConfig,
  userCodexHome,
  withoutSecrets,
  workerInstructions,
} from "./profile.ts";
import { codexRolloutModel } from "./models.ts";
import { agySandboxPlan, hiddenStateDir, homeOf, opencodeStateDirs, sandboxed } from "./sandbox.ts";
import type { Launch, SandboxPlan } from "./sandbox.ts";
import { AGY_DARWIN_COMMANDS, checkDarwinAgy, prepareDarwinAgy } from "./agy-darwin.ts";
import { snapshot } from "./worktree.ts";
import { snapshotLines, ingestLive, ingestTurn, publishOutbox } from "./project/ingest.ts";
import type { LiveLines } from "./project/ingest.ts";
import { sharedInput } from "./project/shared-read.ts";
import { prepareAttachmentInput } from "./project/body.ts";
import { ensureShelfRoot } from "./project/files.ts";
import { projectReadable, readConfig, validVerify } from "./project/store.ts";
import { COMMIT_INSTRUCTIONS, projectAppendix, withAppendix } from "./project/instructions.ts";
import { loadProjectInstructions } from "./project/project-instructions.ts";
import { steerHookFor } from "./project/steer.ts";
import { CLOUD_AGENT, cloudAppendix, MAX_CLOUD_PROMPT_BYTES } from "./cloud.ts";
import type { CloudJob, CloudLine } from "./cloud.ts";

export function interruptMarker(dir: string, record: SessionRecord): string {
  return join(dir, "interrupt-" + record.casmId + "-" + (record.turns.length + 1));
}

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
    if (process.platform === "darwin" && (error as NodeJS.ErrnoException).code === "EPERM") {
      if (processStart(pid) === null) return false;
      const stat = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
        encoding: "utf8",
      }).stdout.trim();
      if (stat === "" || stat.startsWith("Z")) return false;
      try {
        process.kill(pid, signal);
        return true;
      } catch (inner) {
        if ((inner as NodeJS.ErrnoException).code === "ESRCH") return false;
      }
    }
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
    throw failure(5, `--in-place requires a git worktree root: ${cwd}`);
  }
  verifyWriteConfined(adapter);
}
// Writing is allowed only for an agent/OS pair whose sandbox has been checked.
// macOS agy also probes Seatbelt in the worker before each writing turn.
export function writeConfined(adapter: Adapter, platform: string = process.platform): boolean {
  return platform === "linux" || platform === "darwin"
    ? adapter.capabilities.writeConfined[platform].verifiedVersion !== null
    : false;
}
export function verifyWriteConfined(adapter: Adapter): void {
  if (!writeConfined(adapter))
    throw failure(5, `writing: 未確認 (${adapter.command}, ${process.platform}); use --read-only`);
}

export async function launchWorker(
  dir: string,
  record: SessionRecord,
  env: NodeJS.ProcessEnv,
  release: () => void,
): Promise<SessionRecord> {
  if (
    process.platform === "linux" &&
    (env.INVOCATION_ID || env.NOTIFY_SOCKET) &&
    env.CASM_NO_SYSTEMD_SCOPE !== "1"
  ) {
    // Only send the record after entering the scope. A missing binary, user bus or
    // permission can therefore fall back without ever launching the worker twice.
    const scope = spawn(
      "systemd-run",
      [
        "--user",
        "--scope",
        "--quiet",
        "--collect",
        "--",
        process.execPath,
        fileURLToPath(import.meta.url),
        dir,
      ],
      {
        cwd: record.cwd,
        env,
        detached: true,
        stdio: ["pipe", "pipe", "ignore"],
        timeout: 12_000,
        killSignal: "SIGKILL",
      },
    );
    let assigned = false;
    const exited = new Promise<void>((resolve) => {
      scope.once("error", () => resolve());
      scope.once("close", () => resolve());
    });
    scope.stdin.on("error", () => {
      /* An early exit is handled on stdout close. */
    });
    try {
      for await (const line of createInterface({ input: scope.stdout })) {
        if (!assigned && line === "scope-ready") {
          assigned = true;
          scope.stdin.end(JSON.stringify(record));
        } else if (assigned && line === "worker-spawned") {
          release();
        } else if (assigned) {
          const result = JSON.parse(line) as { record?: SessionRecord; error?: string };
          if (result.record) return result.record;
          throw failure(1, result.error ?? "Worker startup failed");
        }
      }
      await exited;
      if (assigned) throw failure(1, "Scoped worker launcher exited before ready");
    } finally {
      if (assigned) release();
    }
  }
  return launchDetached(dir, record, env, release);
}

async function launchDetached(
  dir: string,
  record: SessionRecord,
  env: NodeJS.ProcessEnv,
  release: () => void,
): Promise<SessionRecord> {
  const childEnv = requestEnv(env, record.depth, record.aliases[0]!);
  setPair(childEnv, "PARENT", record.parent ?? undefined);
  if (record.attachments?.length) setPair(childEnv, "PROJECT_TAINTED", "1");
  const child = spawn(process.execPath, [cliPath, "_worker", dir, record.casmId], {
    shell: false,
    detached: true,
    cwd: record.cwd,
    env: childEnv,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  try {
    // Tests raise this: parallel suites on a loaded host can take seconds just to load the CLI.
    const startupMs = milliseconds(env, "CASM_WORKER_STARTUP_MS", 5000);
    const ready = await new Promise<SessionRecord>((resolve, reject) => {
      const startup = setTimeout(() => reject(failure(1, "Worker startup timed out")), startupMs);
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
      if (child.pid === undefined) return; // spawn error arrives on the listener above
      const token = processStart(child.pid);
      if (!token) {
        clearTimeout(startup);
        reject(failure(1, "Cannot identify worker process"));
        return;
      }
      saveRecord(dir, { ...record, pid: child.pid, processStart: token });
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

// The worker's own config, no secrets in its environment, and none of the user's Claude setup.
function opencodeEnv(env: NodeJS.ProcessEnv, configHome: string): NodeJS.ProcessEnv {
  return {
    ...withoutSecrets(env),
    XDG_CONFIG_HOME: configHome,
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
  };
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
  let terminating: "timeout" | "cancelled" | null = null;
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  let lastOutputSavedMs = 0;
  const grace = milliseconds(process.env, "CASM_KILL_GRACE_MS", 5000);
  const timeout = milliseconds(process.env, "CASM_WORKER_TIMEOUT_MS", record.timeout * 1000);
  const noteOutput = (): void => {
    const nowMs = Date.now();
    record.lastOutputAt = new Date(nowMs).toISOString();
    if (lastOutputSavedMs === 0 || nowMs - lastOutputSavedMs >= 250) {
      lastOutputSavedMs = nowMs;
      saveRecord(dir, record);
    }
  };
  const cloud = record.agent === CLOUD_AGENT;
  const reasonFor = (kind: "timeout" | "cancelled"): string =>
    cloud
      ? kind === "cancelled"
        ? record.nativeId === null
          ? "cancelled during creation; a cloud session may exist (see claude.ai/code)"
          : "cancelled; the cloud session keeps running"
        : record.nativeId === null
          ? "timeout during creation; a cloud session may exist (see claude.ai/code)"
          : "timeout; the cloud session may still be running (casm resume --collect waits again)"
      : kind === "cancelled"
        ? "cancelled"
        : record.write
          ? "timeout; partial changes remain in worktree"
          : "timeout";
  const board = record.board;
  const boardActive = board !== null && board.access !== "none" && board.id !== null;
  let env = workerEnv(process.env, board);
  let darwinPlan: SandboxPlan | undefined;
  if (
    process.platform === "darwin" &&
    record.agent === "agy" &&
    (record.write || record.agyReadOnlyFallback)
  ) {
    const host = agyEnv(env);
    let prepared = prepareDarwinAgy(host, dir, record.casmId, record.cwd, record.write);
    if (record.write && !checkDarwinAgy(prepared.plan, record.cwd)) {
      record.write = false;
      // A project still owns its branch for review, handoff and delivery.
      // write controls the agent's permissions independently of that lifecycle.
      if (record.project?.role !== "thread" || !record.worktree) record.mode = "read-only";
      record.agyReadOnlyFallback = true;
      saveRecord(dir, record);
      prepared = prepareDarwinAgy(host, dir, record.casmId, record.cwd, false);
    }
    env = prepared.env;
    darwinPlan = prepared.plan;
  }
  const projectInstructions = await readProjectInstructions(dir, record);
  let prompt = composePrompt(record, process.env);
  if (record.project?.role === "thread" && record.write && record.worktree) {
    const verify = readConfig(dir, record.project.name).verify;
    if (verify?.preview && validVerify(verify))
      prompt +=
        "\n\n[casm hub] 作業途中の撮影が有効です。画面変更を確認するには、外部参照のない案件で preview.request を出して撮影を待てます。納品時の検査と撮影は別に行います。";
    else if (verify?.screenshot && validVerify(verify))
      prompt +=
        "\n\n[casm hub] このプロジェクトでは review_ready の後に本人指定の verify で検査と撮影を行い、成功時に hub が画像をファイル一覧に保存する。隔離でできない検査・撮影は理由を報告し、撮影や file.put を待たずに review_ready へ進む。外部資料を参照した場合は承認が必要になる。";
  }
  const instructions = withAppendix(
    workerInstructions(process.env) +
      (!record.project && record.write && record.worktree ? "\n\n" + COMMIT_INSTRUCTIONS : ""),
    record.project,
    projectInstructions,
  );
  const roleHash =
    record.project !== null && adapter.instructionsOnFirstTurnOnly
      ? hashPrompt(instructions)
      : null;
  // The adapter already prepends the role text on the first turn.
  if (record.resume && roleHash !== null && record.deliveredRoleSha256 !== roleHash) {
    // Even a failed turn can leave the new role in the conversation. A rollback must resend it.
    delete record.deliveredRoleSha256;
    saveRecord(dir, record);
    prompt = `${instructions}\n\n${prompt}`;
  }
  let profileNote: string | null = record.agyReadOnlyFallback
    ? "macOS の agy は専用の作業ブランチと隔離検査の成功が必要なため、読み取り専用で起動しました"
    : null;
  if (record.workerHome !== null) {
    const prepared = prepareCodexHome(dir, process.env, instructions, record.workerHome);
    env.CODEX_HOME = prepared.home;
    profileNote = prepared.note;
  }
  const shared =
    record.project?.role === "thread" && !cloud
      ? sharedInput(dir, record.project.name, record.project.thread)
      : [];
  const input = prepareAttachmentInput(dir, record, shared);
  if (input.directory) process.once("exit", input.cleanup);
  if (input.text) prompt += "\n\n" + input.text;
  const darwinAgy = record.agent === "agy" && record.write && process.platform === "darwin";
  if (darwinAgy) prompt = `${AGY_DARWIN_COMMANDS}\n\n${prompt}`;
  const argv = cloud
    ? []
    : adapter.argv({
        prompt,
        images: input.images,
        files: input.files,
        inputDirectory: input.directory,
        write: record.write,
        nativeId: record.resume ? record.nativeId : null,
        model: record.model,
        effort: record.effort,
        instructions,
        steerHook: steerHookFor(dir, record, env),
      });
  // Linux limits a single argv string to 128 KiB. Inline attachments, several long post notices
  // in one wake, or a resent role text can exceed it. Use the CLI's print-mode stdin.
  let attachmentStdin: string | null = null;
  const lastArg = argv.at(-1);
  if (lastArg && (shared.length || Buffer.byteLength(lastArg) >= 120 * 1024)) {
    argv.pop();
    attachmentStdin = lastArg;
    if (record.agent === "agy") {
      attachmentStdin =
        JSON.stringify({
          event: "user",
          message: { role: "user", content: lastArg.slice("-p=".length) },
        }) + "\n";
      argv.push("--input-format", "stream-json", "-p=");
    } else if (record.agent === "codex") argv.push("-");
    else if (record.agent === "grok") {
      argv.splice(argv.indexOf("-p"), 1);
      argv.splice(argv.indexOf("--"), 1, "--prompt-file", "/dev/stdin");
    }
  }
  let launch: Launch = { command: adapter.command, args: argv };
  if (cloud) {
    const job = cloudJob(dir, record);
    const cloudBody = cloudPrompt(record, job, projectInstructions, input.text);
    if (input.text && Buffer.byteLength(cloudBody) > MAX_CLOUD_PROMPT_BYTES)
      throw failure(2, "添付を含む本文が cloud の上限を超えています");
    setPair(env, "CLOUD_JOB", JSON.stringify(job));
    setPair(env, "CLOUD_PROMPT", cloudBody);
    launch = { command: process.execPath, args: [cliPath, "__cloud-turn"] };
  } else if (record.agent === "opencode") {
    env = opencodeEnv(env, prepareOpencodeConfig(dir));
    if (record.write)
      launch = sandboxed(
        {
          home: homeOf(process.env),
          writable: opencodeStateDirs(env),
          exposedReadOnly: [
            env.XDG_CONFIG_HOME!,
            ...projectReadable(dir, record.project),
            ...(input.directory ? [input.directory] : []),
          ],
          exposedWritable: [record.cwd],
          hiddenExtra: [
            ...(env.XDG_RUNTIME_DIR ? [env.XDG_RUNTIME_DIR] : []),
            ...hiddenStateDir(homeOf(process.env), dir),
          ],
        },
        adapter.command,
        argv,
      );
  } else if (record.agent === "agy") {
    if (!darwinPlan) env = agyEnv(env);
    let plan = darwinPlan;
    if (process.platform === "linux") {
      plan = agySandboxPlan(
        homeOf(process.env),
        dir,
        prepareAgyStateDir(dir, record.casmId),
        record.cwd,
        record.write,
        process.env,
      );
    }
    if (plan) {
      if (record.project) ensureShelfRoot(dir, record.project.name);
      plan.exposedReadOnly.push(...projectReadable(dir, record.project));
      if (input.directory) plan.exposedReadOnly.push(input.directory);
      launch = sandboxed(plan, adapter.command, argv);
    }
  }
  if (boardActive) saveRecord(dir, record);
  let relays: Promise<void> = Promise.resolve();
  let attempts = 0;
  // casm project: the turn is tainted when the worker reads outside content, and also when the hub
  // delivered events from a tainted turn (the taint floor), so taint is not laundered by a hop.
  const marker = interruptMarker(dir, record);
  const projectActive = record.project !== null;
  const inherited = projectActive && (shared.length > 0 || projectTainted(process.env));
  let direct = projectActive && alwaysTainted(record.agent);
  // What made the turn direct, for the ledger (src/board.ts TaintBasis).
  const taintBasis: TaintBasis[] & { more?: number } = [];
  // Stage 2: "@casm" lines are taken while the turn runs; the final read skips them.
  const projectBudget = { lines: 0, bytes: 0 };
  const projectLive: LiveLines = new Map();
  let pending = "";
  const child = spawn(launch.command, launch.args, {
    shell: false,
    cwd: record.cwd,
    env,
    stdio: [attachmentStdin === null ? "ignore" : "pipe", "pipe", "pipe"],
  });
  if (attachmentStdin !== null && child.stdin) {
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") writeSync(err, error.message);
    });
    if (record.agent === "agy") child.stdin.write(attachmentStdin);
    else child.stdin.end(attachmentStdin);
  }
  const rememberId = (nativeId: string | null): void => {
    if (nativeId === null || nativeId === record.nativeId) return;
    record.nativeId = nativeId;
    const alias = `${record.agent}:${nativeId}`;
    if (!record.aliases.includes(alias)) record.aliases.push(alias);
    saveRecord(dir, record);
  };
  // claude-cloud: the child reports what it did; the supervisor keeps it in record.cloud.
  const onCloudLine = (line: string): void => {
    let value: CloudLine;
    try {
      value = JSON.parse(line) as CloudLine;
    } catch {
      return;
    }
    if (value.type === "heads")
      record.cloud = {
        remote: value.remote,
        branch: null,
        sessionUrl: null,
        startedFrom: null,
        turn: 0,
        received: 0,
        seenHeads: value.heads,
        collect: false,
      };
    else if (value.type === "session" && record.cloud !== null) {
      record.cloud.sessionUrl = value.url;
      record.cloud.startedFrom = value.startedFrom;
      record.cloud.turn = 1;
      rememberId(value.id);
    } else if (value.type === "sent" && record.cloud !== null) record.cloud.turn += 1;
    else if (value.type === "turn" && record.cloud !== null) {
      record.cloud.branch ??= value.branch;
      record.cloud.head = value.head;
      record.cloud.received = Math.max(record.cloud.received, value.turn);
    } else return;
    saveRecord(dir, record);
  };
  // Lines are read in output order, so a tool_use seen before a candidate taints that candidate.
  const onLine = (line: string): void => {
    if (cloud) {
      onCloudLine(line);
      return;
    }
    if (line.trim() === "" || (!boardActive && !projectActive && record.agent !== "agy")) return;
    let event;
    try {
      event = adapter.events(line);
      if (attachmentStdin !== null && record.agent === "agy" && JSON.parse(line).event === "result")
        child.stdin?.end();
    } catch (error) {
      if (error instanceof SyntaxError) return;
      rethrow(error as Error);
    }
    rememberId(event.nativeId);
    if (projectActive) {
      collectTaint(taintBasis, event);
      if (!direct && taintBasis.length > 0) direct = true;
    }
    if (projectActive && !finished && !existsSync(marker))
      for (const text of event.texts)
        ingestLive(dir, record, text, direct || inherited, projectBudget, projectLive, direct);
    if (!boardActive) return;
    if (!board.tainted && !alwaysTainted(record.agent) && taints(event)) {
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
    if (killTimer !== null) {
      clearTimeout(killTimer);
      killTimer = null;
    }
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
    // What the CLI ran, for the window to name a default model (models.ts). Kept from an earlier
    // turn when this one does not say.
    const ranModel =
      parsed.model ??
      (record.agent === "codex" && record.nativeId !== null
        ? codexRolloutModel(env.CODEX_HOME || userCodexHome(process.env), record.nativeId)
        : null);
    if (ranModel) record.ranModel = ranModel;
    const interrupted = existsSync(marker);
    if (interrupted) forcedReason = "interrupted";
    record.status = interrupted ? "done" : forcedReason === null ? parsed.status : "failed";
    record.result =
      boardActive && parsed.result !== null ? stripCandidates(parsed.result) : parsed.result;
    record.reason =
      forcedReason ?? (record.status === "failed" ? stderr.slice(-2000) || parsed.reason : null);
    if (!interrupted && profileNote !== null)
      record.reason = [record.reason, profileNote].filter(Boolean).join("; ");
    if (record.worktree || cloud) {
      const drafts =
        record.status === "done" && !interrupted
          ? snapshotLines(record.result, projectBudget, projectLive)
          : [];
      if (!cloud)
        snapshot(record, process.env, drafts, () =>
          publishOutbox(dir, record, drafts, projectLive, direct || inherited),
        );
      else if (record.cloud?.head && record.project) {
        const pr = drafts.findLast((p) => p.kind === "pr");
        const head = record.cloud.head;
        if (pr)
          record.copy = {
            head,
            ...publication(pr, fallbackSubject([], head), record.project.thread),
          };
      }
    }
    if (record.project !== null) {
      // Written before the record is saved as finished: a hub that sees the turn end finds its events.
      const ingested = ingestTurn(
        dir,
        record,
        record.result,
        interrupted ? "interrupted" : record.status,
        record.reason,
        direct || inherited,
        {
          direct,
          inherited,
          budget: projectBudget,
          live: projectLive,
          usage: parsed.usage ?? null,
          ...(direct && {
            taintBasis: alwaysTainted(record.agent)
              ? { always: record.agent, calls: [] }
              : { calls: taintBasis, more: taintBasis.more ?? 0 },
          }),
        },
      );
      record.result = ingested.result;
      if (!ingested.ok) {
        record.status = "failed";
        record.reason = [record.reason, ingested.note].filter(Boolean).join("; ");
      }
    }
    if (roleHash !== null && record.status === "done" && !interrupted)
      record.deliveredRoleSha256 = roleHash;
    const finishedAt = new Date().toISOString();
    record.finishedAt = finishedAt;
    record.turns.push({
      status: record.status,
      result: record.result,
      reason: record.reason,
      startedAt: record.turnStartedAt ?? record.startedAt,
      finishedAt,
      promptSha256: hashPrompt(record.prompt),
      promptFirstLine: firstLineOfPrompt(record.prompt),
    });
    saveRecord(dir, record);
    if (interrupted) rmSync(marker, { force: true });
    closeSync(out);
    closeSync(err);
    release();
  };
  const beginTerminate = (kind: "timeout" | "cancelled"): void => {
    if (finished || terminating !== null) return;
    terminating = kind;
    clearTimeout(timer);
    signalGroup(process.pid, "SIGTERM");
    killTimer = setTimeout(() => {
      finish(null, reasonFor(kind));
      signalGroup(process.pid, "SIGKILL");
    }, grace);
  };
  process.on("SIGTERM", () => beginTerminate("cancelled"));
  const timer = setTimeout(() => beginTerminate("timeout"), timeout);
  child.stdout!.setEncoding("utf8");
  child.stderr!.setEncoding("utf8");
  child.stdout!.on("data", (data: string) => {
    if (data.length > 0) noteOutput();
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
  child.stderr!.on("data", (data: string) => {
    if (data.length > 0) noteOutput();
    stderr = (stderr + data).slice(-2000);
    writeSync(err, data);
  });
  child.once("error", (error) => finish(null, error.message));
  child.once("close", (code) => {
    if (pending !== "") onLine(pending);
    pending = "";
    if (terminating !== null) {
      finish(code, reasonFor(terminating));
      signalGroup(process.pid, "SIGKILL");
      return;
    }
    // Wait for queued relays so the saved counts include them; a timeout finishes without them.
    void relays.then(() => {
      if (terminating === null) finish(code, null);
    });
  });
  process.send?.({ ready: true, record });
}

// The cloud turn this run waits for: creation is turn 1, a send is the next one, collect waits
// again for the last one sent.
function cloudJob(dir: string, record: SessionRecord): CloudJob {
  const state = record.cloud;
  const op: CloudJob["op"] =
    record.nativeId === null ? "create" : state?.collect ? "collect" : "send";
  return {
    op,
    casmId: record.casmId,
    sessionId: record.nativeId,
    turn: op === "create" ? 1 : op === "collect" ? state!.turn : state!.turn + 1,
    cwd: record.cwd,
    stateDir: dir,
    name:
      record.project === null
        ? `casm-${record.casmId.slice(0, 8)}`
        : `casm-${record.project.name}-${record.project.thread}`,
    remote: state?.remote ?? null,
    branch: state?.branch ?? null,
    seenHeads: state?.seenHeads ?? {},
  };
}
// A project's instructions for this turn; a broken list or a missing project gives none rather
// than stopping the turn (the role appendix still applies).
async function readProjectInstructions(dir: string, record: SessionRecord): Promise<string | null> {
  if (record.project === null) return null;
  try {
    return await loadProjectInstructions(dir, record.project.name, process.env);
  } catch {
    return null;
  }
}
// The cloud session has no place for a role text, so the project appendix leads the prompt; the
// turn-file instructions close it.
function cloudPrompt(
  record: SessionRecord,
  job: CloudJob,
  projectText: string | null,
  attachments: string,
): string {
  if (job.op === "collect") return "";
  return [
    record.project === null ? null : projectAppendix(record.project),
    projectText,
    record.prompt,
    attachments || null,
    cloudAppendix(record.casmId, job.turn),
  ]
    .filter((part) => part !== null)
    .join("\n\n");
}

// systemd-run --scope preserves ordinary pipes. The actual supervisor gets its own
// process group and the usual private Node IPC channel inside that scope.
if (import.meta.main) {
  writeSync(1, "scope-ready\n");
  try {
    normalizeEnv(process.env);
    const record = JSON.parse(readFileSync(0, "utf8")) as SessionRecord;
    const ready = await launchDetached(process.argv[2]!, record, process.env, () =>
      writeSync(1, "worker-spawned\n"),
    );
    writeFileSync(1, JSON.stringify({ record: ready }) + "\n");
  } catch (error) {
    writeFileSync(1, JSON.stringify({ error: errorMessage(error as Error) }) + "\n");
    process.exitCode = 1;
  }
}
