// casm project: the per-project event ledger (append-only events.jsonl) and project.json.
// Every writer appends under the project's keyed lock; readers ignore a half-written last line.
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { agents } from "../handle.ts";
import type { Agent } from "../handle.ts";
import {
  acquireKeyedLock,
  atomicWrite,
  ensurePrivateSubdir,
  failure,
  isMissing,
  privateRead,
  rethrow,
} from "../state.ts";

export const LEDGER_VERSION = 1;
export const COORD = "coord";
export type Origin = "human" | "agent" | "hub";
export type Event = {
  v: number;
  seq: number;
  at: string;
  kind: string;
  origin: Origin;
  thread?: string;
  [key: string]: unknown;
};
export type NewEvent = { kind: string; origin: Origin; thread?: string; [key: string]: unknown };
export type ProjectConfig = {
  schemaVersion: number;
  name: string;
  createdAt: string;
  repo: string;
  coordinator: "claude" | "codex" | "agy";
  // Optional: passed to the coordinator's CLI when a coordinator session starts (renew included).
  coordinatorModel?: string;
  coordinatorEffort?: string;
  agents: Agent[];
  dailyThreads: number;
  autonomy: { coordinatorTurns: number; threadSendsPerDay: number };
  // Stage 2, all optional: route for `auto` requests, outcome recording, compact thresholds.
  router?: { command: string[]; timeoutSec?: number };
  recorder?: { command: string[] };
  defaultAgent?: string;
  compact?: { contextTokens?: number; turns?: number };
  // The person's check command, run by the hub in a review_ready thread's worktree (verify.ts).
  verify?: { command: string[]; timeoutSec?: number };
};

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const THREAD = /^t-[0-9a-f]{8}$/;
const CARD = /^c-[1-9][0-9]*$/;
export function checkName(name: string): string {
  if (!NAME.test(name))
    throw failure(
      2,
      `Invalid project name: ${JSON.stringify(name)} — 小文字英数字とハイフンで 1〜40 文字（先頭は英数字）。例: my-app`,
    );
  return name;
}
export function checkThread(id: string, allowCoord = true): string {
  if (THREAD.test(id) || (allowCoord && id === COORD)) return id;
  throw failure(
    2,
    `Invalid thread id: ${JSON.stringify(id)} — t- と 16 進 8 桁（例: t-0123abcd）${allowCoord ? "か coord" : ""}。casm thread list <project> で確かめる`,
  );
}
export function checkCard(id: string): number {
  if (!CARD.test(id))
    throw failure(
      2,
      `Invalid card id: ${JSON.stringify(id)} — c- と数字（例: c-12）。casm inbox <project> で確かめる`,
    );
  return Number(id.slice(2));
}

function verifyPrivateDir(path: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isDirectory() || (stat.mode & 0o077) !== 0)
    throw failure(3, `Unsafe project directory: ${path}`);
}
export function projectPath(dir: string, name: string): string {
  const path = join(ensurePrivateSubdir(dir, "projects"), checkName(name));
  try {
    verifyPrivateDir(path);
  } catch (error) {
    if (isMissing(error as NodeJS.ErrnoException))
      throw failure(
        2,
        `Project not found: ${name} — 一覧は casm project list、作るなら casm project init ${name} --cwd <repo>`,
      );
    throw error;
  }
  return path;
}
export function listProjects(dir: string): string[] {
  const root = ensurePrivateSubdir(dir, "projects");
  return readdirSync(root)
    .filter((name) => NAME.test(name))
    .toSorted();
}

// A path (or one of its parents) that holds the state directory, or lies inside it.
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if (isMissing(error as NodeJS.ErrnoException)) return resolve(path);
    rethrow(error as Error);
  }
}
export function overlapsState(dir: string, path: string): boolean {
  const a = real(dir) + sep;
  const b = real(path) + sep;
  return a.startsWith(b) || b.startsWith(a);
}

export function initProject(
  dir: string,
  options: {
    name: string;
    repo: string;
    coordinator?: string;
    coordinatorModel?: string;
    coordinatorEffort?: string;
    agents?: string[];
  },
): { project: string; dir: string } {
  checkName(options.name);
  const coordinator = options.coordinator ?? "claude";
  if (coordinator !== "claude" && coordinator !== "codex" && coordinator !== "agy")
    throw failure(2, `--coordinator must be claude, codex or agy (got ${coordinator})`);
  const list = options.agents ?? ["claude", "codex", "opencode", "agy"];
  if (list.length === 0)
    throw failure(2, `--agents is empty — カンマ区切りで渡す。例: --agents claude,codex`);
  for (const agent of list)
    if (!(agents as readonly string[]).includes(agent))
      throw failure(2, `Unknown agent in --agents: ${agent} (choose from: ${agents.join(", ")})`);
  let repo: string;
  try {
    repo = realpathSync(options.repo);
  } catch {
    throw failure(
      2,
      `--cwd does not exist: ${options.repo} — エージェントが作業する既存のリポジトリ（ディレクトリ）を渡す`,
    );
  }
  if (overlapsState(dir, repo))
    throw failure(
      2,
      `--cwd must not contain or lie inside the casm state directory: ${repo} — 状態ディレクトリ（${real(dir)}）と重ならないリポジトリを渡す`,
    );
  const root = ensurePrivateSubdir(dir, "projects");
  const path = join(root, options.name);
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw failure(
        2,
        `Project already exists: ${options.name} — 別の名前にするか、既存のものを使う（casm project list / casm inbox ${options.name}）`,
      );
    rethrow(error as Error);
  }
  const config: ProjectConfig = {
    schemaVersion: LEDGER_VERSION,
    name: options.name,
    createdAt: new Date().toISOString(),
    repo,
    coordinator,
    ...(options.coordinatorModel === undefined
      ? {}
      : { coordinatorModel: options.coordinatorModel }),
    ...(options.coordinatorEffort === undefined
      ? {}
      : { coordinatorEffort: options.coordinatorEffort }),
    agents: [...new Set(list)] as Agent[],
    dailyThreads: 10,
    autonomy: { coordinatorTurns: 10, threadSendsPerDay: 20 },
  };
  atomicWrite(join(path, "project.json"), `${JSON.stringify(config, null, 2)}\n`);
  const fd = openSync(
    join(path, "events.jsonl"),
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  fchmodSync(fd, 0o600);
  closeSync(fd);
  return { project: options.name, dir: path };
}
// The person's check command (verify.ts); undefined removes it.
export function setVerify(
  dir: string,
  name: string,
  verify: { command: string[]; timeoutSec?: number } | undefined,
): ProjectConfig {
  const config = readConfig(dir, name);
  const next: ProjectConfig = { ...config };
  if (verify === undefined) delete next.verify;
  else next.verify = verify;
  atomicWrite(join(projectPath(dir, name), "project.json"), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}
export function readConfig(dir: string, name: string): ProjectConfig {
  const path = projectPath(dir, name);
  const config = JSON.parse(privateRead(join(path, "project.json"))) as ProjectConfig;
  if (config.name !== name) throw failure(3, `project.json name mismatch: ${name}`);
  return config;
}

type Parsed = { events: Event[]; goodBytes: number };
function parse(text: string): Parsed {
  const events: Event[] = [];
  let offset = 0;
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (index === lines.length - 1) {
      // The text after the final newline is a line still being written (or nothing).
      return { events, goodBytes: offset };
    }
    if (line === "") {
      offset += 1;
      continue;
    }
    let event: Event;
    try {
      event = JSON.parse(line) as Event;
    } catch {
      if (index === lines.length - 2 && lines[lines.length - 1] === "")
        return { events, goodBytes: offset };
      throw failure(3, `Corrupt ledger line ${index + 1}`);
    }
    if (typeof event !== "object" || event === null || typeof event.seq !== "number")
      throw failure(3, `Corrupt ledger line ${index + 1}`);
    events.push(event);
    offset += Buffer.byteLength(line, "utf8") + 1;
  }
  return { events, goodBytes: offset };
}
export function readEvents(dir: string, name: string): Event[] {
  return parse(privateRead(join(projectPath(dir, name), "events.jsonl"))).events;
}

// Appends what build returns, under the project lock, so a check and the write it guards are
// atomic. Returns the appended events (empty when build returns none).
export function appendEvents(
  dir: string,
  name: string,
  build: (events: Event[]) => NewEvent[],
): Event[] {
  const path = join(projectPath(dir, name), "events.jsonl");
  const release = acquireKeyedLock(dir, `project:${name}`);
  try {
    const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW);
    try {
      if ((fstatSync(fd).mode & 0o077) !== 0)
        throw failure(3, `Unsafe ledger permissions: ${path}`);
      const text = readFileSync(fd, "utf8");
      const parsed = parse(text);
      const additions = build(parsed.events);
      if (additions.length === 0) return [];
      if (parsed.goodBytes < Buffer.byteLength(text, "utf8")) ftruncateSync(fd, parsed.goodBytes);
      let seq = parsed.events.at(-1)?.seq ?? 0;
      const at = new Date().toISOString();
      const written: Event[] = additions.map((addition) => {
        const { kind, origin, ...rest } = addition;
        return { v: LEDGER_VERSION, seq: ++seq, at, kind, origin, ...rest } as Event;
      });
      const data = written.map((event) => `${JSON.stringify(event)}\n`).join("");
      writeSync(fd, data, parsed.goodBytes, "utf8");
      fsyncSync(fd);
      return written;
    } finally {
      closeSync(fd);
    }
  } finally {
    release();
  }
}
export function append(dir: string, name: string, event: NewEvent): Event {
  return appendEvents(dir, name, () => [event])[0]!;
}

// The project memory and file shelf, shown read-only to opencode/agy workers of that project
// inside a sandbox that hides the rest of the state directory.
export function projectReadable(dir: string, binding: { name: string } | null): string[] {
  if (binding === null) return [];
  const root = join(dir, "projects", binding.name);
  return ["memory", "files"]
    .map((name) => join(root, name))
    .filter((path) => {
      try {
        const stat = lstatSync(path);
        return stat.isDirectory() && !stat.isSymbolicLink();
      } catch {
        return false;
      }
    });
}
