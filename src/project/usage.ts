import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { stripWorkerEnv } from "../env.ts";
import { userRouter } from "./route.ts";
import type { ProjectConfig } from "./store.ts";

const providers = { claude: "claude", codex: "codex", agy: "antigravity" } as const;
const windows = { five_hour: "5時間", seven_day: "週間", monthly: "月間" };
const unavailable = "取得できない";
const cache = new Map<string, { at: number; text: string }>();
const ttl = 60_000;

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Render only fixed labels, percentages and timestamps. Never forward provider reasons or errors.
function describe(state: unknown, now: number): string {
  if (!object(state) || state.status !== "supported") return unavailable;
  const parts: string[] = [];
  if (state.exhausted === true || state.refused === true) parts.push("上限到達");
  if (Array.isArray(state.windows)) {
    for (const [id, label] of Object.entries(windows)) {
      const w: unknown = state.windows.find((item) => object(item) && item.id === id);
      if (!object(w)) continue;
      const { usedPercent, sampledAt, resetsAt } = w;
      if (
        typeof usedPercent !== "number" ||
        !(usedPercent >= 0 && usedPercent <= 100) ||
        typeof sampledAt !== "number" ||
        !Number.isSafeInteger(sampledAt) ||
        sampledAt > now ||
        now - sampledAt > 30 * 60_000 ||
        (resetsAt != null && (typeof resetsAt !== "number" || resetsAt <= now))
      )
        continue;
      parts.push(
        `${label} ${w.estimated === true ? "推定" : ""}${usedPercent}%使用${w.limited === true ? "（上限到達）" : ""}（${new Date(sampledAt).toISOString()}計測）`,
      );
    }
  }
  return parts.join("、") || unavailable;
}

function current(
  command: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  builtIn: boolean,
): Promise<{ stdout: string; partial: boolean }> {
  return new Promise((resolve) => {
    const child = execFile(
      command[0]!,
      command.slice(1),
      {
        cwd,
        env: stripWorkerEnv(env),
        timeout: 5000,
        killSignal: "SIGKILL",
        maxBuffer: 64 * 1024,
        encoding: "utf8",
      },
      (error, stdout) => {
        // ai-usage exits 1 if even one provider failed. Keep the other providers' readings.
        const partial = builtIn && error?.code === 1;
        resolve({ stdout: !error || partial ? stdout : "", partial });
      },
    );
    child.stdin?.end();
  });
}

// The casm-usage router returns a choice, not percentages. Read the same current snapshot
// directly, only for a configured user router with the local tools installed.
export async function usageSummary(
  config: ProjectConfig,
  env: NodeJS.ProcessEnv,
  clock = Date.now,
): Promise<string> {
  const now = clock();
  const line = (value: string) =>
    `[casm hub] モデルの利用枠（${new Date(now).toISOString()}照会） ${value}`;
  try {
    const candidates = Object.entries(providers).filter(([agent]) =>
      config.agents.some((a) => a === agent),
    );
    if (!candidates.length) return line(unavailable);
    let command = config.router?.usageCommand;
    let cwd = config.repo;
    if (!config.router) {
      if (!env.HOME || !isAbsolute(env.HOME) || !userRouter(env)) return line(unavailable);
      cwd = env.HOME;
      const bin = join(cwd, ".local", "bin");
      if (!existsSync(join(bin, "casm-usage"))) return line(unavailable);
      command = [
        join(bin, "ai-usage"),
        "current",
        ...candidates.map(([, provider]) => provider),
        "--json",
        "--timeout",
        "3",
      ];
    }
    if (!Array.isArray(command) || !command.length || !command.every((s) => typeof s === "string"))
      return line(unavailable);
    const key = JSON.stringify([cwd, env.HOME, !!config.router, command, candidates]);
    const prior = cache.get(key);
    if (prior && now >= prior.at && now - prior.at < ttl) return prior.text;
    let text = line(unavailable);
    try {
      const { stdout, partial } = await current(command, cwd, env, !config.router);
      const response: unknown = JSON.parse(stdout);
      if (object(response) && response.v === 1 && object(response.providers)) {
        const states = response.providers;
        if (!partial || Object.values(states).some((s) => object(s) && s.status === "error"))
          text = line(
            candidates
              .map(([agent, provider]) => `${agent} ${describe(states[provider], clock())}`)
              .join(" / "),
          );
      }
    } catch {
      // Cache failures too. stderr can contain credentials.
    }
    for (const [k, entry] of cache) if (now - entry.at >= ttl) cache.delete(k);
    cache.set(key, { at: now, text });
    return text;
  } catch {
    return line(unavailable);
  }
}
