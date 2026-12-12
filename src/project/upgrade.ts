// casm upgrade: bring the clone casm runs from to its upstream, install and build what casm web
// needs, then restart a running web and hub that still run older code. One command for what
// otherwise is git pull, pnpm install, a build and two restarts by hand.
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { acquireKeyedLock, failure } from "../state.ts";
import { pending, serviceRestart } from "./runtime.ts";
import type { Restarted, Target } from "./runtime.ts";

export const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

const buildSteps = [
  { phase: "install", args: ["install", "--frozen-lockfile"] },
  { phase: "build", args: ["run", "build:web"] },
] as const;
// Run asynchronously so the Web handler can serve progress during install and build.
export async function buildUpgrade(
  root: string,
  env: NodeJS.ProcessEnv,
  progress?: (phase: "install" | "build") => void,
) {
  for (const { phase, args } of buildSteps) {
    progress?.(phase);
    const command = "pnpm " + args.join(" ");
    if (!progress) process.stderr.write(`casm upgrade: ${command}\n`);
    await new Promise<void>((resolve, reject) => {
      const child = spawn("pnpm", args, {
        cwd: root,
        env,
        stdio: progress ? "ignore" : ["ignore", 2, 2],
        timeout: progress ? 600000 : 0,
      });
      child.once("error", (error) => reject(failure(1, error.message)));
      child.once("close", (code) =>
        code === 0 ? resolve() : reject(failure(1, `${command} failed in ${root} (exit ${code})`)),
      );
    });
  }
}

export type UpgradeOptions = { pull: boolean; root?: string; env?: NodeJS.ProcessEnv };
type Failed = { target: Target; state: "failed"; error: string };
export type Upgraded = {
  from: string;
  to: string;
  web: Restarted | Failed;
  hub: Restarted | Failed;
};

// Progress and tool output go to stderr, so stdout stays one JSON object.
function step(root: string, env: NodeJS.ProcessEnv, command: string, args: readonly string[]) {
  process.stderr.write(`casm upgrade: ${command} ${args.join(" ")}\n`);
  const result = spawnSync(command, args, { cwd: root, env, stdio: ["ignore", 2, 2] });
  if (result.error) throw failure(1, `${command}: ${result.error.message}`);
  if (result.status !== 0)
    throw failure(1, `${command} ${args.join(" ")} failed in ${root} (exit ${result.status})`);
}

function head(root: string, env: NodeJS.ProcessEnv) {
  const result = spawnSync("git", ["rev-parse", "--short", "HEAD"], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  if (result.status !== 0) throw failure(1, `${root} is not a git clone casm can update`);
  return result.stdout.trim();
}

export async function upgrade(dir: string, options: UpgradeOptions): Promise<Upgraded> {
  const release = acquireKeyedLock(dir, "upgrade", { attempts: 1 });
  try {
    if (pending(dir, "web") || pending(dir, "hub")) throw failure(4, "Restart already pending");
    const root = options.root ?? repoRoot;
    const env = options.env ?? process.env;
    const from = head(root, env);
    if (options.pull) step(root, env, "git", ["pull", "--ff-only"]);
    const to = head(root, env);
    await buildUpgrade(root, env);
    const restartOne = async (target: Target): Promise<Restarted | Failed> => {
      process.stderr.write(`casm upgrade: ${target}\n`);
      try {
        return await serviceRestart(dir, target, { onlyIfStale: true, env });
      } catch (error) {
        return { target, state: "failed", error: (error as Error).message };
      }
    };
    // The window first, so the person sees the new one while the hub restarts.
    const web = await restartOne("web");
    const hub = await restartOne("hub");
    return { from, to, web, hub };
  } finally {
    release();
  }
}
