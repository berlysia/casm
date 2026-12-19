import { approvedDelivery } from "./delivery-state.ts";
// casm project: the per-project event ledger (append-only events.jsonl) and project.json.
// Every writer appends under the project's keyed lock; readers ignore a half-written last line.
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdtempSync,
  renameSync,
  rmSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { sessions, validateEffort } from "../run.ts";
import { getAdapter } from "../adapters/index.ts";
import { allThreads } from "./thread.ts";
import { removeNotifyProject } from "./web/notify.ts";
import type { Proof } from "./human.ts";
import { agents } from "../handle.ts";
import type { Agent } from "../handle.ts";
import {
  acquireKeyedLock,
  atomicWrite,
  ensurePrivateSubdir,
  failure,
  isMissing,
  privateRead,
  processMatches,
  rethrow,
} from "../state.ts";
import type { Event, Origin } from "./types.ts";

export type { Event, Origin } from "./types.ts";

export const LEDGER_VERSION = 1;
export const COORD = "coord";
export type NewEvent = { kind: string; origin: Origin; thread?: string; [key: string]: unknown };
export type ProjectConfig = {
  schemaVersion: number;
  name: string;
  createdAt: string;
  projectId?: string;
  revision?: number;
  archivedAt?: string;
  repo: string;
  coordinator: "claude" | "codex" | "agy";
  // Optional: passed to the coordinator's CLI when a coordinator session starts (renew included).
  coordinatorModel?: string;
  coordinatorEffort?: string;
  agents: Agent[];
  sharedReadRoot?: string; // Human-configured path relative to ~/.local/state/shared-tmp.
  allowedReadPaths?: Record<string, { path: string; expiresAt: number; id: string }>;
  readPathsRevision?: number;
  dailyThreads?: number;
  spawnPolicy?: AutonomyPolicy["spawnPolicy"];
  autonomousSpawnLimit?: number;
  delivery?: AutonomyPolicy["delivery"];
  policyRevision?: number;
  autonomy: { coordinatorTurns: number; threadSendsPerDay: number };
  // Stage 2, all optional: route for `auto` requests, outcome recording, compact thresholds.
  router?: { command: string[]; timeoutSec?: number; usageCommand?: string[] };
  recorder?: { command: string[] };
  defaultAgent?: string;
  defaultBranch?: string;
  release?: { integration: string; verified: string; verify: VerifyConfig };
  compact?: { contextTokens?: number; turns?: number };
  // The person's check command, run by the hub in a review_ready thread's worktree (verify.ts).
  verify?: VerifyConfig;
  // Instruction sources for this project (https URL or absolute path), read again on every turn
  // after the common list (project-instructions.ts).
  instructions?: string[];
  // GitHub CI watch (ci.ts). Absent: on for a github.com origin, default branch, 30 minutes.
  ci?: CiConfig;
};

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const THREAD = /^t-[0-9a-f]{8}$/;
const CARD = /^c-[1-9][0-9]*$/;
export function checkName(name: string): string {
  if (typeof name !== "string" || !NAME.test(name))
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
export function listProjects(
  dir: string,
  filter: "active" | "archived" | "all" = "active",
): string[] {
  const root = ensurePrivateSubdir(dir, "projects");
  return readdirSync(root)
    .filter((name) => {
      if (!NAME.test(name)) return false;
      if (filter === "all") return true;
      try {
        return (readConfig(dir, name).archivedAt !== undefined) === (filter === "archived");
      } catch (error) {
        // A concurrent delete may have renamed the directory since readdir.
        if (!lstatSync(join(root, name), { throwIfNoEntry: false })) return false;
        throw error;
      }
    })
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
  const a = join(real(dir), sep);
  const b = join(real(path), sep);
  return a.startsWith(b) || b.startsWith(a);
}

export function projectSettings(
  coordinator: unknown = "claude",
  list: unknown = ["claude", "codex", "opencode", "agy"],
): Pick<ProjectConfig, "coordinator" | "agents"> {
  if (coordinator !== "claude" && coordinator !== "codex" && coordinator !== "agy")
    throw failure(2, `調整役は claude、codex、agy から選んでください`);
  if (!Array.isArray(list) || list.length === 0)
    throw failure(2, `利用するエージェントを1つ以上選んでください`);
  for (const agent of list)
    if (!(agents as readonly string[]).includes(agent))
      throw failure(2, `利用できるエージェントは ${agents.join("、")} です`);
  return { coordinator, agents: [...new Set<Agent>(list)] };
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
    canonicalRepo?: boolean;
  },
): { project: string; dir: string } {
  checkName(options.name);
  if (options.name === "help") throw failure(2, 'Project name "help" is reserved');
  const settings = projectSettings(options.coordinator, options.agents);
  let repo: string;
  try {
    repo = realpathSync(options.repo);
  } catch {
    if (options.canonicalRepo) throw failure(2, "許可されたリポジトリではありません");
    throw failure(
      2,
      `--cwd does not exist: ${options.repo} — エージェントが作業する既存のリポジトリ（ディレクトリ）を渡す`,
    );
  }
  if (options.canonicalRepo && repo !== options.repo)
    throw failure(2, "許可されたリポジトリではありません");
  if (overlapsState(dir, repo))
    throw failure(
      2,
      `--cwd must not contain or lie inside the casm state directory: ${repo} — 状態ディレクトリ（${real(dir)}）と重ならないリポジトリを渡す`,
    );
  const root = ensurePrivateSubdir(dir, "projects");
  const path = join(root, options.name);
  const release = acquireKeyedLock(dir, `project:${options.name}`);
  try {
    if (lstatSync(path, { throwIfNoEntry: false }))
      throw failure(
        2,
        options.canonicalRepo
          ? "同じ名前のプロジェクトがあります。別の名前を指定してください"
          : `Project already exists: ${options.name} — 別の名前にするか、既存のものを使う（casm project list / casm inbox ${options.name}）`,
      );
    const config: ProjectConfig = {
      schemaVersion: LEDGER_VERSION,
      name: options.name,
      createdAt: new Date().toISOString(),
      repo,
      projectId: randomUUID(),
      revision: 0,
      ...DEFAULT_POLICY,
      ...settings,
      ...(options.coordinatorModel && { coordinatorModel: options.coordinatorModel }),
      ...(options.coordinatorEffort && { coordinatorEffort: options.coordinatorEffort }),
      autonomy: DEFAULT_AUTONOMY,
    };
    const staging = mkdtempSync(join(root, ".create-"));
    try {
      atomicWrite(join(staging, "project.json"), `${JSON.stringify(config, null, 2)}\n`);
      atomicWrite(join(staging, "events.jsonl"), "");
      renameSync(staging, path);
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      throw error;
    }
    return { project: options.name, dir: path };
  } finally {
    release();
  }
}
// Model ids as the CLIs list them (agy models, codex debug models, claude aliases or ids).
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/#@-]{0,99}$/;
export type CoordinatorChoice = { agent: string; model?: string; effort?: string };
export function checkCoordinatorChoice(choice: CoordinatorChoice): ProjectConfig["coordinator"] {
  const { coordinator } = projectSettings(choice.agent, [choice.agent]);
  if (choice.model !== undefined && (typeof choice.model !== "string" || !MODEL.test(choice.model)))
    throw failure(
      2,
      `Invalid model: ${JSON.stringify(choice.model)} — CLI が一覧に出す id を渡す。例: gemini-4-neon-medium`,
    );
  validateEffort(getAdapter(coordinator), choice.effort);
  return coordinator;
}
// Which agent, model and effort the coordinator runs. The session already running keeps its own
// until the hub next wakes the coordinator; the hub then starts a new session on these (hub.ts).
export function setCoordinator(
  dir: string,
  name: string,
  choice: CoordinatorChoice,
  origin: Origin,
): ProjectConfig {
  const coordinator = checkCoordinatorChoice(choice);
  const release = acquireKeyedLock(dir, `project:${checkName(name)}`);
  try {
    const config = requireActiveProject(dir, name);
    const next: ProjectConfig = { ...config, coordinator };
    delete next.coordinatorModel;
    delete next.coordinatorEffort;
    if (choice.model !== undefined) next.coordinatorModel = choice.model;
    if (choice.effort !== undefined) next.coordinatorEffort = choice.effort;
    appendLocked(
      projectPath(dir, name),
      () => [
        {
          kind: "coordinator.configured",
          origin,
          thread: COORD,
          agent: coordinator,
          model: choice.model ?? null,
          effort: choice.effort ?? null,
        },
      ],
      () =>
        atomicWrite(
          join(projectPath(dir, name), "project.json"),
          `${JSON.stringify(next, null, 2)}\n`,
        ),
    );
    return next;
  } finally {
    release();
  }
}
export type AutonomyPolicy = {
  spawnPolicy: "auto" | "gate-tainted" | "manual";
  autonomousSpawnLimit: number;
  delivery: { mode: "auto" | "manual"; route?: "pr" | "direct" };
  // Stored as autonomy.coordinatorTurns in project.json.
  coordinatorTurns: number;
};
// Without coordinatorTurns the saved value stays as it is.
export type PolicyInput = Omit<AutonomyPolicy, "coordinatorTurns"> & { coordinatorTurns?: number };
const DEFAULT_AUTONOMY: ProjectConfig["autonomy"] = { coordinatorTurns: 10, threadSendsPerDay: 20 };
const DEFAULT_POLICY: PolicyInput = {
  spawnPolicy: "auto",
  autonomousSpawnLimit: 12,
  delivery: { mode: "manual" },
};

export function checkPolicy(input: unknown): PolicyInput {
  const p = input as Partial<PolicyInput> | null;
  if (
    !p ||
    !(p.spawnPolicy === "auto" || p.spawnPolicy === "gate-tainted" || p.spawnPolicy === "manual")
  )
    throw failure(2, "spawnPolicy は auto, gate-tainted, manual のいずれかです");
  if (!Number.isSafeInteger(p.autonomousSpawnLimit) || p.autonomousSpawnLimit! < 1)
    throw failure(2, "autonomousSpawnLimit は 1 以上の整数です");
  if (p.delivery?.mode !== "auto" && p.delivery?.mode !== "manual")
    throw failure(2, "delivery.mode は auto または manual です");
  const route = p.delivery.route;
  if (route !== undefined && route !== "pr" && route !== "direct")
    throw failure(2, "delivery.route は pr または direct です");
  const turns = p.coordinatorTurns;
  if (turns !== undefined && (!Number.isSafeInteger(turns) || turns < 1))
    throw failure(2, "coordinatorTurns は 1 以上の整数です");
  return {
    spawnPolicy: p.spawnPolicy,
    autonomousSpawnLimit: p.autonomousSpawnLimit!,
    delivery: { mode: p.delivery.mode, ...(route && { route }) },
    ...(turns !== undefined && { coordinatorTurns: turns }),
  };
}

export function policyOf(config: ProjectConfig): AutonomyPolicy {
  const { spawnPolicy, autonomousSpawnLimit, delivery } = { ...DEFAULT_POLICY, ...config };
  return {
    ...checkPolicy({ spawnPolicy, autonomousSpawnLimit, delivery }),
    // Shown as stored: a value edited by hand before it was checked must stay readable.
    coordinatorTurns: config.autonomy?.coordinatorTurns ?? DEFAULT_AUTONOMY.coordinatorTurns,
  };
}

export function autoAuthorized(config: ProjectConfig, events: Event[]): boolean {
  if (config.delivery?.mode !== "auto") return false;
  const approval = events.findLast((e) => e.kind === "policy.changed");
  return (
    approval?.origin === "human" &&
    ["tty", "passkey"].includes(String(approval.assurance)) &&
    approval.policyRevision === config.policyRevision &&
    (approval.policy as AutonomyPolicy)?.delivery?.mode === "auto" &&
    ((approval.policy as AutonomyPolicy).delivery.route ?? "pr") === (config.delivery.route ?? "pr")
  );
}

export function setPolicy(
  dir: string,
  name: string,
  input: PolicyInput,
  proof: Proof,
  expected: { projectId: string; revision: number; policyRevision: number },
): AutonomyPolicy {
  if (proof.assurance !== "tty" && proof.assurance !== "passkey")
    throw failure(13, "端末または passkey で本人確認してください");
  const { coordinatorTurns, ...rest } = checkPolicy(input);
  const release = acquireKeyedLock(dir, `project:${checkName(name)}`);
  try {
    const config = requireActiveProject(dir, name);
    if (
      config.projectId !== expected.projectId ||
      config.revision !== expected.revision ||
      (config.policyRevision ?? 0) !== expected.policyRevision
    )
      throw failure(4, "設定が変わりました。再取得してください");
    const root = projectPath(dir, name);
    // Older clients only edit automation. Preserve the separately selected delivery route.
    if (!rest.delivery.route && config.delivery?.route) rest.delivery.route = config.delivery.route;
    const policyRevision = expected.policyRevision + 1;
    const next: ProjectConfig = { ...config, ...rest, policyRevision };
    if (coordinatorTurns !== undefined)
      next.autonomy = { ...DEFAULT_AUTONOMY, ...config.autonomy, coordinatorTurns };
    const policy = policyOf(next);
    appendLocked(
      root,
      () => [{ ...proof, kind: "policy.changed", origin: "human", policy, policyRevision }],
      () => atomicWrite(join(root, "project.json"), JSON.stringify(next, null, 2) + "\n"),
    );
    return policy;
  } finally {
    release();
  }
}

export type CiConfig = {
  off?: true;
  branch?: string;
  workflow?: string;
  intervalSec?: number;
};
export function validCi(ci: CiConfig): boolean {
  return (
    typeof ci === "object" &&
    ci !== null &&
    Object.keys(ci).every((key) => ["off", "branch", "workflow", "intervalSec"].includes(key)) &&
    (ci.off === undefined || (ci.off === true && Object.keys(ci).length === 1)) &&
    (ci.branch === undefined ||
      (typeof ci.branch === "string" && /^[A-Za-z0-9._/-]{1,200}$/.test(ci.branch))) &&
    (ci.workflow === undefined ||
      (typeof ci.workflow === "string" && /^[A-Za-z0-9._ -]{1,100}$/.test(ci.workflow))) &&
    (ci.intervalSec === undefined ||
      (Number.isSafeInteger(ci.intervalSec) && ci.intervalSec >= 300))
  );
}
// The CI watch settings (ci.ts); undefined returns to the default.
export function setCi(dir: string, name: string, ci: CiConfig | undefined): ProjectConfig {
  const release = acquireKeyedLock(dir, `project:${checkName(name)}`);
  try {
    const config = requireActiveProject(dir, name);
    const next: ProjectConfig = { ...config };
    if (ci === undefined || Object.keys(ci).length === 0) delete next.ci;
    else if (validCi(ci)) next.ci = ci;
    else throw failure(2, "Invalid ci configuration");
    atomicWrite(join(projectPath(dir, name), "project.json"), `${JSON.stringify(next, null, 2)}\n`);
    return next;
  } finally {
    release();
  }
}

export type VerifyConfig = {
  command: string[];
  timeoutSec?: number;
  screenshot?: boolean;
  preview?: boolean;
};

export function validVerify(verify: VerifyConfig): boolean {
  return (
    Array.isArray(verify?.command) &&
    verify.command.length > 0 &&
    verify.command.every((arg) => typeof arg === "string" && arg !== "" && !arg.includes("\0")) &&
    (verify.timeoutSec === undefined ||
      (Number.isSafeInteger(verify.timeoutSec) && verify.timeoutSec > 0)) &&
    (verify.screenshot === undefined || typeof verify.screenshot === "boolean") &&
    (verify.preview === undefined || (verify.preview === true && verify.screenshot === true))
  );
}

// The person's check command (verify.ts); undefined removes it.
export function setVerify(
  dir: string,
  name: string,
  verify: VerifyConfig | undefined,
): ProjectConfig {
  const release = acquireKeyedLock(dir, `project:${checkName(name)}`);
  try {
    const config = requireActiveProject(dir, name);
    const next: ProjectConfig = { ...config };
    if (verify === undefined) delete next.verify;
    else if (validVerify(verify)) next.verify = verify;
    else throw failure(2, "Invalid verify configuration");
    const root = projectPath(dir, name);
    appendLocked(
      root,
      () => [{ kind: "verify.changed", origin: "human", assurance: "tty", verify: verify ?? null }],
      () => atomicWrite(join(root, "project.json"), JSON.stringify(next, null, 2) + "\n"),
    );
    return next;
  } finally {
    release();
  }
}
// The project's own instruction sources (project-instructions.ts); an empty list removes them.
export function setInstructions(dir: string, name: string, sources: string[]): ProjectConfig {
  const release = acquireKeyedLock(dir, `project:${checkName(name)}`);
  try {
    const config = requireActiveProject(dir, name);
    const next: ProjectConfig = { ...config };
    if (sources.length === 0) delete next.instructions;
    else next.instructions = sources;
    atomicWrite(join(projectPath(dir, name), "project.json"), `${JSON.stringify(next, null, 2)}\n`);
    return next;
  } finally {
    release();
  }
}
type CurrentConfig = ProjectConfig & { projectId: string; revision: number };
export function readConfig(dir: string, name: string): CurrentConfig {
  const path = projectPath(dir, name);
  const config = JSON.parse(privateRead(join(path, "project.json"))) as ProjectConfig;
  if (config.name !== name) throw failure(3, `project.json name mismatch: ${name}`);
  if (config.release !== undefined) {
    const { integration, verified, verify } = config.release ?? {};
    if (
      integration === verified ||
      !validVerify(verify) ||
      verify.screenshot ||
      ![integration, verified].every(
        (name) =>
          typeof name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name) && name !== "HEAD",
      )
    )
      throw failure(3, "release には異なるブランチ名と撮影なしの検査コマンドが必要です");
  }
  // Reading a legacy project is side-effect free; its first transition persists this identity.
  const projectId =
    config.projectId ??
    createHash("sha256")
      .update(JSON.stringify([name, config.createdAt]))
      .digest("hex");
  return { ...config, projectId, revision: config.revision ?? 0 };
}

export function requireActiveProject(dir: string, name: string): CurrentConfig {
  const config = readConfig(dir, name);
  if (config.archivedAt !== undefined) throw failure(2, `Project is archived: ${name}`);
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
  commit?: () => void,
): Event[] {
  const release = acquireKeyedLock(dir, `project:${checkName(name)}`);
  try {
    requireActiveProject(dir, name);
    return appendLocked(projectPath(dir, name), build, commit);
  } finally {
    release();
  }
}

function appendLocked(
  root: string,
  build: (events: Event[]) => NewEvent[],
  commit?: () => void,
): Event[] {
  const path = join(root, "events.jsonl");
  const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    if ((fstatSync(fd).mode & 0o077) !== 0) throw failure(3, `Unsafe ledger permissions: ${path}`);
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
    try {
      fsyncSync(fd);
      commit?.();
    } catch (error) {
      ftruncateSync(fd, parsed.goodBytes);
      throw error;
    }
    return written;
  } finally {
    closeSync(fd);
  }
}
export function append(dir: string, name: string, event: NewEvent): Event {
  return appendEvents(dir, name, () => [event])[0]!;
}

type VersionCheck = { revision?: number; projectId?: string };

function changeProject<T>(
  dir: string,
  name: string,
  expected: VersionCheck,
  change: (config: CurrentConfig, path: string) => T,
): T {
  // A sweep can be between selecting a waiting worker and starting its session.
  const endSweep = acquireKeyedLock(dir, `sweep:${checkName(name)}`, { attempts: 1 });
  try {
    const release = acquireKeyedLock(dir, `project:${name}`);
    try {
      const config = readConfig(dir, name);
      if (
        (expected.projectId !== undefined && expected.projectId !== config.projectId) ||
        (expected.revision !== undefined && expected.revision !== config.revision)
      )
        throw failure(2, `Project changed after confirmation: ${name}`);
      return change(config, projectPath(dir, name));
    } finally {
      release();
    }
  } finally {
    endSweep();
  }
}

// Only resource accounting is shared. Delivery eligibility uses verify receipts alone.
export function runningHostCheck(events: Event[]) {
  const previews = new Set(
    events.filter((e) => e.kind === "preview.finished").map((e) => e.request),
  );
  const finished = new Set(
    events.filter((e) => e.kind === "verify.finished").map((e) => e.started),
  );
  return events.some(
    (e) =>
      ((e.kind === "verify.started" && !finished.has(e.seq)) ||
        (e.kind === "preview.started" && !previews.has(e.request))) &&
      typeof e.pid === "number" &&
      processMatches(e.pid, typeof e.pidStart === "string" ? e.pidStart : null),
  );
}

function requireIdle(dir: string, name: string): void {
  const events = readEvents(dir, name);
  if (
    runningHostCheck(events) ||
    events.some(
      (e) => e.kind === "delivery.approved" && e.thread && approvedDelivery(events, e.thread),
    ) ||
    sessions(dir).some((record) => record.project?.name === name && record.status === "running") ||
    allThreads(dir, name).some((thread) => thread.state === "working")
  )
    throw failure(4, `Project is working: ${name}`);
}

function setArchived(
  dir: string,
  name: string,
  archived: boolean,
  proof: Proof & VersionCheck,
): CurrentConfig {
  return changeProject(dir, name, proof, (config, path) => {
    if ((config.archivedAt !== undefined) === archived)
      throw failure(2, `Project is already ${archived ? "archived" : "active"}: ${name}`);
    requireIdle(dir, name);
    if (archived) config.archivedAt = new Date().toISOString();
    else delete config.archivedAt;
    config.revision++;
    appendLocked(
      path,
      () => [
        {
          ...proof,
          kind: archived ? "project.archived" : "project.unarchived",
          origin: "human",
          projectId: config.projectId,
          revision: config.revision,
        },
      ],
      () => atomicWrite(join(path, "project.json"), `${JSON.stringify(config, null, 2)}\n`),
    );
    return config;
  });
}

export function archiveProject(
  dir: string,
  name: string,
  proof: Proof & VersionCheck,
): CurrentConfig {
  return setArchived(dir, name, true, proof);
}
export function unarchiveProject(
  dir: string,
  name: string,
  proof: Proof & VersionCheck,
): CurrentConfig {
  return setArchived(dir, name, false, proof);
}

export function deleteProject(dir: string, name: string, options: VersionCheck = {}): void {
  changeProject(dir, name, options, (config, path) => {
    requireIdle(dir, name);
    if (overlapsState(dir, config.repo)) throw failure(3, "Unsafe project repository");
    const trash = ensurePrivateSubdir(dir, "trash");
    const homes = ["thread", "coordinator"]
      .map((role) => join(dir, `codex-home-${name}-${role}`))
      .filter((home) => lstatSync(home, { throwIfNoEntry: false }) !== undefined);
    for (const home of homes) verifyPrivateDir(home);
    // Detach all name-scoped data before reclamation. Cleanup failure must never
    // let a new project inherit an old worker home.
    const moved: { source: string; target: string }[] = [];
    try {
      for (const source of [...homes, path]) {
        const target = join(trash, `${name}-${randomUUID()}`);
        renameSync(source, target);
        moved.push({ source, target });
      }
      removeNotifyProject(dir, name);
    } catch (error) {
      for (const { source, target } of moved.toReversed()) renameSync(target, source);
      throw error;
    }
    for (const { target } of moved) rmSync(target, { recursive: true, force: true });
  });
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
