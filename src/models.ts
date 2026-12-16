// Which models each CLI offers, and which one it runs when casm passes no --model, so the window
// can name the model instead of only the agent.
import { execFile, spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// effort: what the CLI runs this model with when casm passes no effort, when the CLI says so.
export type ModelChoice = { id: string; label: string; effort?: string };
export type CliDefault = { model: string | null; effort: string | null };
// default: what the CLI itself names as its default, when it has a way to say so (codex).
export type ModelCatalog = { models: ModelChoice[]; default?: CliDefault };

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}
function jsonField(path: string, field: string): string | null {
  const text = readText(path);
  if (text === null) return null;
  try {
    const value = (JSON.parse(text) as Record<string, unknown>)[field];
    return typeof value === "string" && value !== "" ? value : null;
  } catch {
    return null;
  }
}

// What the CLI runs with no --model/--effort, read from its own settings. codex is not read here:
// casm runs it with a CODEX_HOME of its own (profile.ts) that has no config.toml, so codex falls
// back to its built-in default, which no file names; its app-server names it (listModels).
export function cliDefault(agent: string, env: NodeJS.ProcessEnv): CliDefault {
  const home = env.HOME || homedir();
  if (agent === "agy")
    // agy keeps the model's display name here (e.g. "Orchestrator (Neon)").
    return {
      model: jsonField(join(home, ".gemini", "antigravity-cli", "settings.json"), "model"),
      effort: null,
    };
  if (agent === "claude")
    return {
      model: env.ANTHROPIC_MODEL || jsonField(join(home, ".claude", "settings.json"), "model"),
      effort: null,
    };
  return { model: null, effort: null };
}

// Claude Code takes aliases and full ids; it has no command that lists them.
const CLAUDE_MODELS: ModelChoice[] = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
  { id: "claude-fable-5-2", label: "Claude Fable 5.2" },
];

function run(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { env, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

// `agy models` prints "id<TAB>display name" lines after a "Fetching..." line.
export function parseAgyModels(text: string): ModelChoice[] {
  return text
    .split("\n")
    .map((line) => line.split("\t"))
    .filter((cols) => cols.length >= 2 && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(cols[0]!.trim()))
    .map(([id, label]) => ({ id: id!.trim(), label: label!.trim() }));
}

// One page of the codex app-server's model/list result. isDefault marks the model codex runs with
// no -m and no config.toml; defaultReasoningEffort is the effort it runs a model with when none is
// passed (checked against codex-cli 0.177.4).
export type CodexModelPage = {
  data?: {
    id?: unknown;
    displayName?: unknown;
    isDefault?: unknown;
    defaultReasoningEffort?: unknown;
    hidden?: unknown;
  }[];
  nextCursor?: unknown;
};
const nonEmpty = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;
export function parseCodexModelList(pages: CodexModelPage[]): ModelCatalog {
  const entries = pages
    .flatMap((page) => page.data ?? [])
    .filter((m) => nonEmpty(m.id) !== null && m.hidden !== true);
  const models = entries.map((m) => {
    const effort = nonEmpty(m.defaultReasoningEffort);
    return {
      id: m.id as string,
      label: nonEmpty(m.displayName) ?? (m.id as string),
      ...(effort !== null && { effort }),
    };
  });
  // Exactly one mark names the default; none or several leave it unnamed rather than guessed.
  const marked = entries.filter((m) => m.isDefault === true);
  const only = marked.length === 1 ? marked[0]! : null;
  return {
    models,
    ...(only !== null && {
      default: { model: only.id as string, effort: nonEmpty(only.defaultReasoningEffort) },
    }),
  };
}

// Asks `codex app-server` (JSON-RPC lines on stdio) for model/list page by page, then stops it.
function codexModelPages(env: NodeJS.ProcessEnv, timeoutMs = 30_000): Promise<CodexModelPage[]> {
  return new Promise((resolve, reject) => {
    const child = spawn("codex", ["app-server"], { env, stdio: ["pipe", "pipe", "ignore"] });
    const pages: CodexModelPage[] = [];
    let buffer = "";
    let done = false;
    const end = (error: Error | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill();
      if (error === null) resolve(pages);
      else reject(error);
    };
    const timer = setTimeout(() => end(new Error("codex app-server timed out")), timeoutMs);
    const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const list = (id: number, cursor: string | null) =>
      send({ id, method: "model/list", params: cursor === null ? {} : { cursor } });
    child.on("error", end);
    child.on("exit", () => end(new Error("codex app-server exited before listing models")));
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        // end() stops the child; lines after its answer are not read.
        if (done) break;
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        let message: { id?: unknown; result?: unknown; error?: { message?: unknown } };
        try {
          message = JSON.parse(line) as typeof message;
        } catch {
          continue;
        }
        if (typeof message.id !== "number") continue;
        if (message.error) {
          end(new Error(`codex app-server: ${String(message.error.message ?? "error")}`));
          continue;
        }
        if (message.id === 1) {
          send({ method: "initialized" });
          list(2, null);
          continue;
        }
        const page = (message.result ?? {}) as CodexModelPage;
        pages.push(page);
        // A cursor that never ends would loop; codex lists far fewer than 20 pages.
        const cursor = nonEmpty(page.nextCursor);
        if (cursor !== null && pages.length < 20) list(message.id + 1, cursor);
        else end(null);
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "casm", version: "0" } } });
  });
}

export async function listModels(agent: string, env: NodeJS.ProcessEnv): Promise<ModelCatalog> {
  if (agent === "claude") return { models: CLAUDE_MODELS };
  if (agent === "agy") return { models: parseAgyModels(await run("agy", ["models"], env)) };
  if (agent === "codex") return parseCodexModelList(await codexModelPages(env));
  return { models: [] };
}

// The model a codex session last ran, from the turn_context lines of its rollout
// ($CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl). Null when the file or the field is
// missing. codex writes no effort there when none was passed, so only the model is read.
export function codexRolloutModel(codexHome: string, sessionId: string): string | null {
  const suffix = `-${sessionId}.jsonl`;
  const find = (path: string, depth: number): string | null => {
    let names: string[];
    try {
      // Newest dates first: a session is usually looked up on the day it ran.
      names = readdirSync(path).toSorted().toReversed();
    } catch {
      return null;
    }
    for (const name of names) {
      if (depth === 3) {
        if (name.startsWith("rollout-") && name.endsWith(suffix)) return join(path, name);
        continue;
      }
      const found = find(join(path, name), depth + 1);
      if (found !== null) return found;
    }
    return null;
  };
  const file = find(join(codexHome, "sessions"), 0);
  const text = file === null ? null : readText(file);
  if (text === null) return null;
  let model: string | null = null;
  for (const line of text.split("\n")) {
    if (!line.includes('"turn_context"')) continue;
    try {
      const event = JSON.parse(line) as { type?: unknown; payload?: { model?: unknown } };
      if (event.type === "turn_context") model = nonEmpty(event.payload?.model) ?? model;
    } catch {
      // A line cut by a write in progress.
    }
  }
  return model;
}
