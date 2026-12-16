// claude-cloud: Claude Code cloud sessions as casm workers. The cloud returns no turn text to the
// CLI (`claude -p --cloud <id>` only acknowledges), so each turn ends when the session pushes
// `.casm/<casmId>/turn-<k>.json` to a claude/* branch. `casm __cloud-turn` is the child the
// supervisor runs for one turn: it creates the session (or sends the message), then polls the
// remote, and reports what it saw as JSON lines. It never writes the record; the supervisor owns it.
import { setPair } from "./env.ts";
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync } from "node:fs";
import { delimiter, join } from "node:path";

export const CLOUD_AGENT = "claude-cloud";
const sleep = (delay: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, delay));
export const MAX_CLOUD_PROMPT_BYTES = 100 * 1024;
const MAX_TURN_FILE_BYTES = 64 * 1024;

export type CloudState = {
  // The origin URL the cloud session clones (always a github.com URL).
  remote: string;
  head?: string;
  // The branch the first turn file was found on; later turns look only there.
  branch: string | null;
  sessionUrl: string | null;
  // The CLI's "Branch … is not on GitHub, so the cloud session starts from …" line, if any.
  startedFrom: string | null;
  // Cloud turns sent (the creation counts as turn 1) and the highest turn whose file was read.
  turn: number;
  received: number;
  // claude/* heads before creation: a branch that existed then and has not moved is not ours.
  seenHeads: Record<string, string>;
  // This supervisor run only waits for the pending turn (resume --collect).
  collect: boolean;
};
export type CloudJob = {
  op: "create" | "send" | "collect";
  casmId: string;
  sessionId: string | null;
  turn: number;
  cwd: string;
  stateDir: string;
  name: string;
  remote: string | null;
  branch: string | null;
  seenHeads: Record<string, string>;
};
export type CloudLine =
  | { type: "heads"; remote: string; heads: Record<string, string> }
  | { type: "session"; id: string; url: string | null; startedFrom: string | null }
  | { type: "sent" }
  | {
      type: "turn";
      head: string;
      turn: number;
      branch: string;
      status: "done" | "failed";
      result: string;
    }
  | { type: "failed"; reason: string };

export function turnPath(casmId: string, turn: number): string {
  return `.casm/${casmId}/turn-${turn}.json`;
}
// Appended to every prompt sent to the cloud: how this turn reports its end.
export function cloudAppendix(casmId: string, turn: number): string {
  const path = turnPath(casmId, turn);
  return `---
[casm] このセッションは casm が起動した。このターンの作業を終えたら、最後に次の手順を必ず行う。
1. ${path} に JSON を書く: {"turn":${turn},"status":"done","result":"<このターンの最終の返答の全文>"}（作業を完了できなかったときは "status":"failed" とし、result に理由を書く）。
2. その変更を commit し、claude/ で始まる作業ブランチへ push する（ターンの作業の変更と同じブランチ）。
3. PR を作るときは、turn ファイルを push した後で .casm/ を消す commit を足す。`;
}

const GITHUB =
  /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)/i;
export function isGithubRemote(url: string): boolean {
  return GITHUB.test(url.trim());
}

function emit(line: CloudLine): void {
  process.stdout.write(`${JSON.stringify(line)}\n`);
}
// A bare repository is named with --git-dir rather than entered with -C: safe.bareRepository=explicit
// (a common hardening setting) refuses to discover a bare repository from the working directory.
function git(
  args: string[],
  cwd?: string,
  gitDir?: string,
): { status: number | null; stdout: string; stderr: string } {
  const prefix =
    gitDir !== undefined ? [`--git-dir=${gitDir}`] : cwd !== undefined ? ["-C", cwd] : [];
  const result = spawnSync("git", [...prefix, ...args], {
    shell: false,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}
// Fetching goes to CASM_CLOUD_FETCH_URL when set (tests point it at a local bare repository).
function fetchUrl(remote: string): string {
  return process.env.CASM_CLOUD_FETCH_URL || remote;
}
export function lsRemote(remote: string): Record<string, string> | string {
  const listed = git(["ls-remote", fetchUrl(remote), "refs/heads/claude/*"]);
  if (listed.status !== 0) return `git ls-remote failed: ${listed.stderr.trim().slice(-300)}`;
  const heads: Record<string, string> = {};
  for (const line of listed.stdout.split("\n")) {
    const [sha, ref] = line.split("\t");
    if (sha && ref?.startsWith("refs/heads/")) heads[ref.slice("refs/heads/".length)] = sha;
  }
  return heads;
}

function findExecutable(name: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    const path = join(dir, name);
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      // next
    }
  }
  return null;
}
function claudeBin(): string {
  return process.env.CASM_CLOUD_CLAUDE || findExecutable("claude") || "claude";
}
// eslint-disable-next-line no-control-regex -- terminal escapes are control characters
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
export function plainText(output: string): string {
  return output.replace(ANSI, "").replace(/\r/g, "");
}
export function parseCreation(output: string): {
  id: string | null;
  url: string | null;
  startedFrom: string | null;
} {
  const text = plainText(output);
  const url = /https:\/\/claude\.ai\/code\/(session_[A-Za-z0-9]+)/.exec(text);
  const id = url?.[1] ?? /\b(session_[A-Za-z0-9]{8,})\b/.exec(text)?.[1] ?? null;
  const startedFrom =
    text
      .split("\n")
      .find((line) => line.includes("is not on GitHub"))
      ?.trim() ?? null;
  return { id, url: id === null ? null : `https://claude.ai/code/${id}`, startedFrom };
}

function run(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; input?: string; timeoutMs: number },
): Promise<{ code: number | null; output: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      detached: true,
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let output = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        // already gone
      }
    }, options.timeoutMs);
    child.stdout!.setEncoding("utf8").on("data", (data: string) => (output += data));
    child.stderr!.setEncoding("utf8").on("data", (data: string) => (stderr += data));
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, output, stderr: stderr + error.message, timedOut });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output, stderr, timedOut });
    });
    if (options.input !== undefined) child.stdin!.end(options.input);
  });
}
function ms(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}
function tail(text: string): string {
  return JSON.stringify(plainText(text).trim().slice(-1000));
}

// `claude --cloud` refuses without a terminal, so it runs under script(1), which gives it one.
// Linux script takes one command string for the shell: the prompt travels in the environment and
// the string is fixed, so the prompt is never parsed by a shell. macOS script takes the argv.
async function create(job: CloudJob, prompt: string): Promise<boolean> {
  const bin = claudeBin();
  const env: NodeJS.ProcessEnv = { ...process.env, SHELL: "/bin/sh" };
  setPair(env, "CLOUD_CLAUDE", bin);
  setPair(env, "CLOUD_PROMPT", prompt);
  setPair(env, "CLOUD_NAME", job.name);
  const style = process.env.CASM_CLOUD_SCRIPT_STYLE ?? process.platform;
  const args =
    style === "darwin"
      ? ["-q", "/dev/null", bin, "--cloud", prompt, "-n", job.name]
      : [
          "-q",
          "-e",
          "-c",
          'exec "$CASM_CLOUD_CLAUDE" --cloud "$CASM_CLOUD_PROMPT" -n "$CASM_CLOUD_NAME"',
          "/dev/null",
        ];
  const result = await run("script", args, {
    cwd: job.cwd,
    env,
    timeoutMs: ms("CASM_CLOUD_CREATE_MS", 60000),
  });
  const all = `${result.output}\n${result.stderr}`;
  const parsed = parseCreation(all);
  if (parsed.id !== null) {
    emit({ type: "session", id: parsed.id, url: parsed.url, startedFrom: parsed.startedFrom });
    return true;
  }
  const text = plainText(all);
  // plainText drops cursor-movement codes, and the spaces they stood for, so match without spaces.
  if (/trust\s*this\s*folder|Do\s*you\s*trust/i.test(text))
    emit({
      type: "failed",
      reason: `claude does not trust ${job.cwd}; run claude once in that directory and accept the trust prompt`,
    });
  else
    emit({
      type: "failed",
      reason: `no cloud session id in the claude --cloud output${result.timedOut ? " (stopped after the creation timeout; a cloud session may exist, see claude.ai/code)" : ""} (exit ${result.code}): ${tail(all)}`,
    });
  return false;
}
async function send(job: CloudJob, prompt: string): Promise<boolean> {
  const result = await run(
    claudeBin(),
    ["-p", "--cloud", job.sessionId!, "--output-format", "json"],
    { cwd: job.cwd, env: { ...process.env, SHELL: "/bin/sh" }, input: prompt, timeoutMs: 120000 },
  );
  let answer: { ok?: unknown; error?: unknown } | null = null;
  for (const line of result.output.split("\n").toReversed()) {
    try {
      const value = JSON.parse(line) as unknown;
      if (typeof value === "object" && value !== null && "ok" in value) {
        answer = value as { ok?: unknown; error?: unknown };
        break;
      }
    } catch {
      // not the JSON line
    }
  }
  if (answer?.ok === true) {
    emit({ type: "sent" });
    return true;
  }
  emit({
    type: "failed",
    reason:
      answer !== null
        ? `cloud send failed: ${String(answer.error ?? "ok:false")}`.slice(0, 1000)
        : `cloud send failed (exit ${result.code}): ${tail(result.stderr || result.output)}`,
  });
  return false;
}

// The commit that last added or changed the turn file, searched back from the tip, so a later
// commit that removes .casm/ (as asked before a PR) does not hide it.
function readTurn(
  bare: string,
  remote: string,
  branch: string,
  casmId: string,
  turn: number,
): { status: "done" | "failed"; result: string } | null {
  const ref = `refs/casm/${branch}`;
  const fetched = git(
    ["fetch", "-q", "--depth", "50", "--no-tags", fetchUrl(remote), `+refs/heads/${branch}:${ref}`],
    undefined,
    bare,
  );
  if (fetched.status !== 0) {
    process.stderr.write(`casm cloud: fetch ${branch} failed: ${fetched.stderr.trim()}\n`);
    return null;
  }
  const path = turnPath(casmId, turn);
  const commit = git(
    ["log", "-1", "--format=%H", "--diff-filter=AM", ref, "--", path],
    undefined,
    bare,
  );
  const sha = commit.stdout.trim();
  if (commit.status !== 0 || sha === "") return null;
  const shown = git(["show", `${sha}:${path}`], undefined, bare);
  if (shown.status !== 0) return null;
  if (Buffer.byteLength(shown.stdout) > MAX_TURN_FILE_BYTES) {
    process.stderr.write(`casm cloud: ${path} on ${branch} exceeds 64 KiB; ignored\n`);
    return null;
  }
  try {
    const value = JSON.parse(shown.stdout) as {
      turn?: unknown;
      status?: unknown;
      result?: unknown;
    };
    if (
      value.turn === turn &&
      (value.status === "done" || value.status === "failed") &&
      typeof value.result === "string"
    )
      return { status: value.status, result: value.result };
  } catch {
    // reported below
  }
  process.stderr.write(`casm cloud: ${path} on ${branch} is not a valid turn file; ignored\n`);
  return null;
}
function bareRepo(job: CloudJob): string {
  const path = join(job.stateDir, "cloud-git", job.casmId);
  if (!existsSync(join(path, "HEAD"))) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    git(["init", "-q", "--bare", path]);
  }
  return path;
}
async function poll(job: CloudJob, remote: string, seen: Record<string, string>): Promise<void> {
  const bare = bareRepo(job);
  const interval = ms("CASM_CLOUD_POLL_MS", 20000);
  const checked = new Map<string, string>();
  for (;;) {
    const heads = lsRemote(remote);
    if (typeof heads === "string") process.stderr.write(`casm cloud: ${heads}\n`);
    else {
      const candidates =
        job.branch !== null
          ? Object.entries(heads).filter(([branch]) => branch === job.branch)
          : Object.entries(heads).filter(([branch, sha]) => seen[branch] !== sha);
      for (const [branch, sha] of candidates) {
        if (checked.get(branch) === sha) continue;
        checked.set(branch, sha);
        const found = readTurn(bare, remote, branch, job.casmId, job.turn);
        if (found !== null) {
          const head = git(["rev-parse", "refs/casm/" + branch], undefined, bare);
          if (head.status !== 0) continue;
          emit({ type: "turn", head: head.stdout.trim(), turn: job.turn, branch, ...found });
          return;
        }
      }
    }
    await sleep(interval);
  }
}

export async function cloudTurn(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const job = JSON.parse(env.PEDUM_CLOUD_JOB || env.CASM_CLOUD_JOB || "null") as CloudJob | null;
  if (job === null) throw new Error("CASM_CLOUD_JOB is not set");
  const prompt = env.PEDUM_CLOUD_PROMPT || env.CASM_CLOUD_PROMPT || "";
  let remote = job.remote;
  let seen = job.seenHeads;
  if (job.op === "create") {
    const origin = git(["remote", "get-url", "origin"], job.cwd);
    const url = origin.stdout.trim();
    if (origin.status !== 0 || url === "") {
      emit({ type: "failed", reason: `no origin remote in ${job.cwd}` });
      return;
    }
    if (!isGithubRemote(url)) {
      emit({ type: "failed", reason: `origin is not a github.com remote: ${url}` });
      return;
    }
    const heads = lsRemote(url);
    if (typeof heads === "string") {
      emit({ type: "failed", reason: heads });
      return;
    }
    remote = url;
    seen = heads;
    emit({ type: "heads", remote: url, heads });
    if (!(await create(job, prompt))) return;
  } else if (job.op === "send") {
    if (!(await send(job, prompt))) return;
  }
  if (remote === null) {
    emit({ type: "failed", reason: "cloud record has no remote" });
    return;
  }
  await poll(job, remote, seen);
}
