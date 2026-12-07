// Which models each CLI offers, and which one it runs when casm passes no --model, so the window
// can name the model instead of only the agent.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type ModelChoice = { id: string; label: string };
export type CliDefault = { model: string | null; effort: string | null };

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

// What the CLI runs with no --model/--effort, read from its own settings. codex is not read: casm
// runs it with a CODEX_HOME of its own (profile.ts) that has no config.toml, so codex falls back to
// its built-in default, which no file names.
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
// `codex debug models` prints {"models": [{slug, display_name, visibility, ...}]}.
export function parseCodexModels(text: string): ModelChoice[] {
  const parsed = JSON.parse(text) as {
    models?: { slug?: unknown; display_name?: unknown; visibility?: unknown }[];
  };
  return (parsed.models ?? [])
    .filter((m) => typeof m.slug === "string" && m.visibility !== "hide")
    .map((m) => ({
      id: m.slug as string,
      label: typeof m.display_name === "string" ? m.display_name : (m.slug as string),
    }));
}

export async function listModels(agent: string, env: NodeJS.ProcessEnv): Promise<ModelChoice[]> {
  if (agent === "claude") return CLAUDE_MODELS;
  if (agent === "agy") return parseAgyModels(await run("agy", ["models"], env));
  if (agent === "codex") return parseCodexModels(await run("codex", ["debug", "models"], env));
  return [];
}
