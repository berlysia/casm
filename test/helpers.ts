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
import { listRecords, processMatches, rethrow } from "../src/state.ts";
export type FakeLog = {
  command: string;
  args: string[];
  self: string;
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
export function sandbox(extra: NodeJS.ProcessEnv = {}, withoutBoard = false) {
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
    XDG_STATE_HOME: dirname(dir),
    TORIFUNE_DEVICE_HOME: join(root, "torifune"),
    PATH: bin,
    TMPDIR: root,
    FAKE_LOG: join(root, "log"),
    FAKE_VERSION_LOG: join(root, "version-log"),
    FAKE_BOARD_LOG: join(root, "board-log"),
    FAKE_BWRAP_LOG: join(root, "bwrap-log"),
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
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Test condition timed out");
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
  spawnSync("/usr/bin/git", ["-C", dir, "init", "--quiet"], { env: gitEnv });
  writeFileSync(join(dir, ".gitkeep"), "");
  spawnSync("/usr/bin/git", ["-C", dir, "add", ".gitkeep"], { env: gitEnv });
  spawnSync("/usr/bin/git", ["-C", dir, "commit", "--quiet", "-m", "init"], { env: gitEnv });
}
