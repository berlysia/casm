// casm upgrade: bring the clone casm runs from to its upstream, install and build what casm web
// needs, then restart a running web and hub that still run older code. One command for what
// otherwise is git pull, pnpm install, a build and two restarts by hand.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { failure } from "../state.ts";
import { serviceRestart } from "./runtime.ts";
import type { Restarted, Target } from "./runtime.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

export type UpgradeOptions = { pull: boolean; root?: string; env?: NodeJS.ProcessEnv };
type Failed = { target: Target; state: "failed"; error: string };
export type Upgraded = {
  from: string;
  to: string;
  web: Restarted | Failed;
  hub: Restarted | Failed;
};

// Progress and tool output go to stderr, so stdout stays one JSON object.
function step(root: string, env: NodeJS.ProcessEnv, command: string, args: string[]) {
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
  const root = options.root ?? repoRoot;
  const env = options.env ?? process.env;
  const from = head(root, env);
  if (options.pull) step(root, env, "git", ["pull", "--ff-only"]);
  const to = head(root, env);
  step(root, env, "pnpm", ["install", "--frozen-lockfile"]);
  step(root, env, "pnpm", ["run", "build:web"]);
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
}
