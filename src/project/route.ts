// casm project stage 2: choosing the agent for `auto` requests, and recording outcomes. Both are
// external commands. A project router overrides the optional per-user router. When the
// router is missing or fails, the project's default agent is used so a request still opens (K13).
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { ProjectConfig } from "./store.ts";

export type Routed =
  | {
      agent: string;
      model: string | null;
      effort: string | null;
      by: "router" | "default";
      reason?: string;
    }
  | { wait: true; until: string | null };
const OUTPUT_BYTES = 64 * 1024;
const AGENT_MARKERS = /^(CASM_SELF|CASM_PARENT|CASM_DEPTH|CASM_PROJECT_TAINTED)$/;
function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !AGENT_MARKERS.test(key)));
}
export function defaultAgent(config: ProjectConfig): string {
  const chosen = config.defaultAgent;
  return chosen !== undefined && (config.agents as string[]).includes(chosen)
    ? chosen
    : config.agents[0]!;
}
function run(
  command: string[],
  input: object,
  cwd: string,
  timeoutSec: number,
  env: NodeJS.ProcessEnv,
): { ok: true; line: string } | { ok: false; reason: string } {
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    command.some((part) => typeof part !== "string")
  )
    return { ok: false, reason: "bad command" };
  const result = spawnSync(command[0]!, command.slice(1), {
    shell: false,
    cwd,
    env: childEnv(env),
    input: `${JSON.stringify(input)}\n`,
    timeout: timeoutSec * 1000,
    maxBuffer: OUTPUT_BYTES,
    encoding: "utf8",
  });
  if (result.error) return { ok: false, reason: result.error.message.slice(0, 200) };
  if (result.status !== 0)
    return { ok: false, reason: `exit ${result.status}: ${(result.stderr ?? "").slice(-200)}` };
  return { ok: true, line: (result.stdout ?? "").split("\n")[0] ?? "" };
}
// Only look in the hub user's config directory, never in the project checkout.
function userRouter(env: NodeJS.ProcessEnv): ProjectConfig["router"] {
  const dir = env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config");
  const path = join(dir, "casm", "router");
  return isAbsolute(path) && existsSync(path) ? { command: [path] } : undefined;
}

export function route(
  config: ProjectConfig,
  request: { kind: string; size: string; title: string },
  env: NodeJS.ProcessEnv,
): Routed {
  const router = config.router ?? userRouter(env);
  const fallback = (reason: string): Routed => ({
    agent: defaultAgent(config),
    model: null,
    effort: null,
    by: "default",
    reason,
  });
  if (router === undefined) return fallback("no router");
  const timeout = Math.min(Math.max(router.timeoutSec ?? 20, 1), 120);
  const out = run(
    router.command,
    { v: 1, ...request, agents: config.agents },
    config.repo,
    timeout,
    env,
  );
  if (!out.ok) return fallback(out.reason);
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(out.line) as Record<string, unknown>;
  } catch {
    return fallback("router output is not JSON");
  }
  if (value?.v !== 1) return fallback("router output has no v: 1");
  if (value.wait === true)
    return { wait: true, until: typeof value.until === "string" ? value.until : null };
  if (typeof value.agent !== "string" || !(config.agents as string[]).includes(value.agent))
    return fallback("router chose an agent outside the project's list");
  const text = (key: string): string | null =>
    typeof value[key] === "string" && /^[A-Za-z0-9._:/#-]{1,80}$/.test(value[key] as string)
      ? (value[key] as string)
      : null;
  return { agent: value.agent, model: text("model"), effort: text("effort"), by: "router" };
}
export function record(
  config: ProjectConfig,
  outcome: object,
  env: NodeJS.ProcessEnv,
): { ok: boolean; reason: string | null } {
  const recorder = config.recorder;
  if (recorder === undefined) return { ok: true, reason: null };
  const out = run(recorder.command, { v: 1, ...outcome }, config.repo, 30, env);
  return out.ok ? { ok: true, reason: null } : { ok: false, reason: out.reason };
}
