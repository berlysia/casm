import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cliPath, signalGroup, sleep } from "../src/proc.ts";
import { randomUUID } from "node:crypto";
import type { BoardState } from "../src/board.ts";
import { listRecords, processMatches, rethrow, saveRecord } from "../src/state.ts";
import type { SessionRecord } from "../src/state.ts";
export type FakeLog = {
  command: string;
  args: string[];
  self: string;
  pedum: {
    self?: string;
    parent?: string;
    depth?: string;
    boardAccess?: string;
    tainted?: string;
    apiToken?: string;
  };
  casmTainted?: string;
  parent: string;
  depth: string;
  cwd: string;
  pid: number;
  board: { AGENT_BOARD?: string; CASM_BOARD?: string; CASM_BOARD_ACCESS?: string };
  codexHome?: string;
  configHome?: string;
  disableClaude?: string;
  secret?: string;
  antigravityKeys?: string[];
  normalVar?: string;
  casmApiToken?: string;
  casmSecret?: string;
  casmBoardAccess?: string;
  torifuneBin?: string;
};
export type VersionLog = {
  command: string;
  args: string[];
  secret?: string;
  casmApiToken?: string;
  casmSecret?: string;
  antigravityKeys?: string[];
  normalVar?: string;
};
export type BoardLog = { command: string; args: string[]; board?: string; cwd: string };
let psDenied: boolean | undefined;
// Without test/sandbox-process.ts, a sandbox that denies ps turns hundreds of hub tests into
// unrelated failures. Stop with the one-line fix instead. Tests that check locks or process
// identity without the mock pass { ps: "optional" }.
function requirePsOrMock(): void {
  if (process.platform !== "darwin" || process.env.CASM_TEST_PS === "1") return;
  psDenied ??= ["EACCES", "EPERM"].includes(
    (spawnSync("/bin/ps", ["-p", String(process.pid)]).error as NodeJS.ErrnoException | undefined)
      ?.code ?? "",
  );
  if (!psDenied) return;
  process.stderr.write(
    "casm test: ps is denied in this sandbox; run with node --import ./test/sandbox-process.ts --test …\n",
  );
  process.exit(1);
}
export function sandbox(
  extra: NodeJS.ProcessEnv = {},
  withoutBoard = false,
  options: { ps?: "required" | "optional" } = {},
) {
  if (options.ps !== "optional") requirePsOrMock();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "casm-test-")));
  const bin = join(root, "bin");
  mkdirSync(bin);
  // No host CLI directory is inherited. git/ps are the only host tools exposed.
  symlinkSync(process.execPath, join(bin, "node"));
  symlinkSync("/usr/bin/git", join(bin, "git"));
  symlinkSync(process.platform === "darwin" ? "/bin/ps" : "/usr/bin/ps", join(bin, "ps"));
  for (const command of ["claude", "codex", "agy", "opencode", "grok", "torifune"]) {
    const path = join(bin, `${command}.ts`);
    copyFileSync(fileURLToPath(new URL("./fake-cli.ts", import.meta.url)), path);
    chmodSync(path, 0o700);
    symlinkSync(path, join(bin, command));
  }
  // bwrap stand-in: records its arguments, then runs the command after the first "--".
  const bwrapPath = join(bin, "bwrap.ts");
  copyFileSync(fileURLToPath(new URL("./fake-bwrap.ts", import.meta.url)), bwrapPath);
  chmodSync(bwrapPath, 0o700);
  symlinkSync(bwrapPath, join(bin, "bwrap"));
  const boardPath = join(bin, "agent-board.ts");
  copyFileSync(fileURLToPath(new URL("./fake-agent-board.ts", import.meta.url)), boardPath);
  chmodSync(boardPath, 0o700);
  if (!withoutBoard) symlinkSync(boardPath, join(bin, "agent-board"));
  const dir = join(root, "state", "casm");
  const env: NodeJS.ProcessEnv = {
    HOME: root,
    ...(process.env.CASM_TEST_PS === "1" && {
      NODE_OPTIONS: "--import=" + new URL("./sandbox-process.ts", import.meta.url).href,
    }),
    XDG_STATE_HOME: dirname(dir),
    TORIFUNE_DEVICE_HOME: join(root, "torifune"),
    PATH: bin,
    TMPDIR: root,
    FAKE_LOG: join(root, "log"),
    FAKE_VERSION_LOG: join(root, "version-log"),
    FAKE_BOARD_LOG: join(root, "board-log"),
    FAKE_BWRAP_LOG: join(root, "bwrap-log"),
    // The fake codex would treat the steer hook's help check as a run (src/project/steer.ts).
    CASM_CODEX_STEER: "off",
    // Concurrent host checks load the machine enough that loading the CLI alone takes seconds.
    // The production 5 s handshake then fails launches that would have succeeded.
    CASM_WORKER_STARTUP_MS: "30000",
    ...extra,
  };
  const logs = (): FakeLog[] => {
    try {
      return readFileSync(env.FAKE_LOG!, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as FakeLog);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      rethrow(error as Error);
    }
  };
  const boardLogs = (): BoardLog[] => {
    try {
      return readFileSync(env.FAKE_BOARD_LOG!, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as BoardLog);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      rethrow(error as Error);
    }
  };
  const cleanup = (): void => {
    try {
      for (const record of listRecords(dir))
        if (
          record.pid !== process.pid &&
          record.pid !== null &&
          processMatches(record.pid, record.processStart)
        )
          signalGroup(record.pid, "SIGKILL");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const bwrapLogs = (): string[][] => {
    try {
      return readFileSync(env.FAKE_BWRAP_LOG!, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      rethrow(error as Error);
    }
  };
  const versionLogs = (): VersionLog[] => {
    try {
      return readFileSync(env.FAKE_VERSION_LOG!, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as VersionLog);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      rethrow(error as Error);
    }
  };
  return { root, bin, dir, env, logs, versionLogs, boardLogs, bwrapLogs, cleanup };
}
export async function cli(
  env: NodeJS.ProcessEnv,
  args: string[],
  input = "",
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [cliPath, ...args], {
    shell: false,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "",
    stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (data: string) => {
    stdout += data;
  });
  child.stderr.on("data", (data: string) => {
    stderr += data;
  });
  child.stdin.end(input);
  return await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}
export async function until(predicate: () => boolean, timeout = 600): Promise<void> {
  const deadline = performance.now() + timeout;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error("Test condition timed out");
    await sleep(5);
  }
}
export function initGitRepo(dir: string, env: NodeJS.ProcessEnv): void {
  const gitEnv: NodeJS.ProcessEnv = {
    ...env,
    GIT_AUTHOR_NAME: "casm-test",
    GIT_AUTHOR_EMAIL: "casm-test@example.invalid",
    GIT_COMMITTER_NAME: "casm-test",
    GIT_COMMITTER_EMAIL: "casm-test@example.invalid",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  spawnSync("/usr/bin/git", ["-C", dir, "init", "--initial-branch=main", "--quiet"], {
    env: gitEnv,
  });
  writeFileSync(join(dir, ".gitkeep"), "");
  spawnSync("/usr/bin/git", ["-C", dir, "add", ".gitkeep"], { env: gitEnv });
  spawnSync("/usr/bin/git", ["-C", dir, "commit", "--quiet", "-m", "init"], { env: gitEnv });
}
export const say = (text: string) => ({
  type: "assistant",
  message: { content: [{ type: "text", text }] },
});
export const use = (name: string, input: object) => ({
  type: "assistant",
  message: { content: [{ type: "tool_use", name, input }] },
});
export const line = (body: string, kind = "finding") =>
  `@agent-board ${JSON.stringify({ kind, body })}`;
export const entry = (body: string, ts: string) => ({
  ts,
  session: "s9",
  harness: "claude",
  agent: null,
  kind: "finding",
  tier: 1,
  body,
  basis: null,
});
export const digest = (entries: object[], extra: object = {}) =>
  JSON.stringify({ board: "b1", callerTainted: false, entries, withheld: 0, ...extra });

export function parentRecord(
  dir: string,
  board: BoardState | null,
  agent: "claude" | "codex" = "claude",
) {
  const casmId = randomUUID();
  const record: SessionRecord = {
    schemaVersion: 1,
    casmId,
    agent,
    nativeId: null,
    aliases: [`${agent}:casm-${casmId}`],
    cwd: "/tmp",
    parent: null,
    depth: 1,
    pid: null,
    processStart: null,
    status: "done",
    result: null,
    reason: null,
    outputFile: "",
    errorFile: "",
    write: false,
    model: null,
    effort: null,
    timeout: 1,
    startedAt: "2026-11-30T00:00:00.000Z",
    finishedAt: "2026-11-30T00:00:00.000Z",
    lastOutputAt: null,
    turnStartedAt: "2026-11-30T00:00:00.000Z",
    prompt: "p",
    resume: false,
    turns: [],
    board,
    mode: "read-only",
    worktree: null,
    workerHome: null,
    project: null,
    cloud: null,
  };
  saveRecord(dir, record);
  return record.aliases[0]!;
}
export const event = (over: object) => ({
  nativeId: null,
  tools: null,
  toolUses: [],
  texts: [],
  ...over,
});
export const boardOf = (over: Partial<BoardState>): BoardState => ({
  access: "rw",
  id: "b1",
  tainted: false,
  written: 0,
  rejected: 0,
  reason: null,
  ...over,
});

export const IDENTITY = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};
export function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...IDENTITY },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
export function repo(root: string): string {
  const path = join(root, "repo");
  mkdirSync(path);
  git(path, "init", "--quiet");
  writeFileSync(join(path, "README"), "base\n");
  git(path, "add", "README");
  git(path, "commit", "--quiet", "-m", "base");
  return path;
}
