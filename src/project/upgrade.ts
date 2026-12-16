// casm upgrade: bring the clone casm runs from to its upstream, install and build what casm web
// needs, then restart a running web and hub that still run older code. One command for what
// otherwise is git pull, pnpm install, a build and two restarts by hand.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { git } from "./git.ts";
import { LEDGER_VERSION, listProjects, readConfig, readEvents } from "./store.ts";
import {
  acquireKeyedLock,
  atomicWrite,
  ensurePrivateSubdir,
  failure,
  isMissing,
  privateRead,
} from "../state.ts";
import { pending, serviceRestart, systemStatus } from "./runtime.ts";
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

export type UpgradeOptions = {
  pull: boolean;
  rollback?: boolean;
  root?: string;
  env?: NodeJS.ProcessEnv;
};
type Failed = { target: Target; state: "failed"; error: string };
export type Upgraded = {
  from: string;
  to: string;
  web: Restarted | Failed;
  hub: Restarted | Failed;
};

type Checkpoint = { root: string; previous: string | null; target: string; confirmed: boolean };

function checkpoint(path: string, root: string): Checkpoint | undefined {
  try {
    const saved = JSON.parse(privateRead(path)) as Checkpoint;
    if (saved.root === root) return saved;
  } catch (error) {
    if (!isMissing(error as NodeJS.ErrnoException)) throw error;
  }
}

// The two releases must explicitly promise the same persistent-state contract.
// Never rewind the ledger, including records written while the update was running.
function compatible(
  dir: string,
  run: (...args: string[]) => string,
  previous: string,
  target: string,
) {
  const contract = (ref: string) => {
    try {
      return run("show", ref + ":src/project/rollback-version");
    } catch {
      throw failure(4, "復旧対象の保存形式の互換性を確認できません");
    }
  };
  if (contract(previous) !== String(LEDGER_VERSION) || contract(target) !== String(LEDGER_VERSION))
    throw failure(4, "保存形式の互換性を確認できません");
  for (const project of listProjects(dir, "all")) {
    if (
      readConfig(dir, project).schemaVersion !== LEDGER_VERSION ||
      readEvents(dir, project).some((e) => e.v !== LEDGER_VERSION)
    )
      throw failure(4, project + " のイベントログの互換性を確認できません");
  }
}

export function confirmUpgrade(
  result: Restarted | Failed,
  wasRunning: boolean,
  service: Pick<
    ReturnType<typeof systemStatus>["web"],
    "running" | "generation" | "restarting" | "updateAvailable"
  >,
): Restarted | Failed {
  if (result.state === "failed") return result;
  if (result.state === "stopped" && !wasRunning && !service.running) return result;
  if (
    !service.running ||
    service.restarting ||
    service.updateAvailable ||
    service.generation !== result.generation
  )
    return { target: result.target, state: "failed", error: "更新後の稼働版を確認できません" };
  return result;
}

export async function upgrade(dir: string, options: UpgradeOptions): Promise<Upgraded> {
  const release = acquireKeyedLock(dir, "upgrade", { attempts: 1 });
  try {
    if (pending(dir, "web") || pending(dir, "hub")) throw failure(4, "Restart already pending");
    const root = resolve(options.root ?? repoRoot);
    const env = options.env ?? process.env;
    const run = (...args: string[]) => git(root, args, env);
    const head = () => run("rev-parse", "HEAD");
    const clean = () => {
      if (run("symbolic-ref", "--short", "HEAD") !== "main" || run("status", "--porcelain"))
        throw failure(4, "未保存の変更がない main でのみ更新・復旧できます");
    };
    clean();
    const current = head();
    const from = run("rev-parse", "--short", "HEAD");
    const file = join(ensurePrivateSubdir(dir, "runtime"), "upgrade-checkpoint.json");
    const saved = checkpoint(file, root);
    const before = systemStatus(dir);
    let target = current;
    let previous: string | null = null;
    if (options.rollback) {
      if (
        options.pull ||
        !saved?.previous ||
        saved.target !== current ||
        !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(saved.previous)
      )
        throw failure(4, "現在の版に対応する復旧先がありません");
      target = saved.previous;
      run("merge-base", "--is-ancestor", target, current);
      compatible(dir, run, target, current);
      clean();
      if (head() !== current) throw failure(4, "復旧前に HEAD が変わりました");
      run("reset", "--keep", target);
    } else {
      if (options.pull) {
        run("fetch", "--no-tags", "origin", "refs/heads/main:refs/remotes/origin/main");
        target = run("rev-parse", "refs/remotes/origin/main");
      }
      run(
        "merge-base",
        "--is-ancestor",
        current,
        options.pull ? target : "refs/remotes/origin/main",
      );
      const stale = [before.web, before.hub].filter((service) => service.updateAvailable);
      const versions = new Set(stale.map((service) => service.gitHead));
      const old = stale[0]?.gitHead;
      if (saved && !saved.confirmed && saved.target === current) {
        previous = saved.previous;
      } else if (stale.length) {
        if (versions.size === 1 && old && /^[a-f0-9]{7,64}$/.test(old))
          previous = run("rev-parse", "--verify", old + "^{commit}");
      } else if (saved?.target === current && current === target) {
        previous = saved.previous;
      } else if (current !== target) previous = current;
      else if (saved?.confirmed) previous = saved.target;
      if (previous === target) previous = null;
      clean();
      if (head() !== current) throw failure(4, "更新前に HEAD が変わりました");
      atomicWrite(file, JSON.stringify({ root, previous, target, confirmed: false }));
      if (target !== current) run("merge", "--ff-only", target);
    }
    const to = run("rev-parse", "--short", "HEAD");
    await buildUpgrade(root, env);
    clean();
    if (head() !== target) throw failure(4, "ビルド中に HEAD が変わりました");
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
    const after = systemStatus(dir);
    const checked = (result: Restarted | Failed) =>
      confirmUpgrade(result, before[result.target].running, after[result.target]);
    const result = { from, to, web: checked(web), hub: checked(hub) };
    if (head() !== target) throw failure(4, "再起動中に HEAD が変わりました");
    if (result.web.state !== "failed" && result.hub.state !== "failed")
      atomicWrite(file, JSON.stringify({ root, previous, target, confirmed: true }));
    return result;
  } finally {
    release();
  }
}
