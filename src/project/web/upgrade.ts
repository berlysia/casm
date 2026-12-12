import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import {
  acquireKeyedLock,
  atomicWrite,
  ensurePrivateSubdir,
  failure,
  isMissing,
  keyedLockHeld,
  privateRead,
} from "../../state.ts";
import {
  pending,
  prepareRestart,
  restart,
  restartConfirmed,
  restartStatus,
  systemStatus,
} from "../runtime.ts";
import { buildUpgrade, repoRoot } from "../upgrade.ts";

export type Plan = { from: string; to: string; web: string; hub: string | null };
type Phase = "fetch" | "install" | "build" | "hub" | "web";
type Job = {
  hubRestart?: string;
  opId: string;
  to: string;
  phase: Phase;
  state: "pending" | "done" | "failed";
};
const execute = promisify(execFile);
const upstream = "refs/remotes/origin/main";

export function webUpgrade(
  dir: string,
  served: () => string | null,
  sourceRoot?: string,
  environment = process.env,
) {
  const cwd = sourceRoot ? join(sourceRoot, "..") : repoRoot;
  const env = () => ({ ...environment, GIT_TERMINAL_PROMPT: "0", CI: "true" });
  const path = () => join(ensurePrivateSubdir(dir, "runtime"), "upgrade.json");
  const save = (job: Job) => atomicWrite(path(), JSON.stringify(job));
  async function git(...args: string[]) {
    const { stdout } = await execute("git", args, { cwd, env: env(), timeout: 30000 });
    return stdout.trim();
  }
  function status(): Job | null {
    let job: Job;
    try {
      job = JSON.parse(privateRead(path()));
    } catch (error) {
      if (isMissing(error as NodeJS.ErrnoException)) return null;
      throw error;
    }
    if (job.state !== "pending") return job;
    if (job.phase === "web") {
      const op = restartStatus(dir, job.opId);
      if (op?.state === "pending") return job;
      job.state =
        restartConfirmed(dir, job.opId, "web", sourceRoot) &&
        served() === job.to &&
        (!job.hubRestart || restartConfirmed(dir, job.hubRestart, "hub", sourceRoot))
          ? "done"
          : "failed";
    } else {
      if (keyedLockHeld(dir, "upgrade")) return job;
      job.state = "failed";
    }
    delete job.hubRestart;
    save(job);
    return job;
  }

  async function inspect() {
    if ((await git("rev-parse", "--show-prefix")) !== "") throw failure(4, "Not a repository root");
    await git(
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      "--no-write-fetch-head",
      "origin",
      "refs/heads/main:" + upstream,
    );
    const to = await git("rev-parse", "--verify", upstream);
    const from = await git("rev-parse", "--verify", "HEAD");
    if (![from, to].every((hash) => /^[a-f0-9]{40,64}$/.test(hash)))
      throw failure(4, "main の版を確認できません");
    const revision = served();
    let behind: number | null = null;
    if (revision) {
      try {
        await git("merge-base", "--is-ancestor", revision, to);
        behind = Number(await git("rev-list", "--count", revision + ".." + to));
      } catch {
        /* shallow or divergent history */
      }
    }
    let reason = "";
    if ((await git("rev-parse", "--abbrev-ref", "HEAD")) !== "main")
      reason = "実行元が main ではありません";
    else if (await git("status", "--porcelain")) reason = "実行元に未コミットの変更があります";
    else {
      try {
        await git("merge-base", "--is-ancestor", from, to);
      } catch {
        reason = "main を早送りできません";
      }
    }
    const { web, hub } = systemStatus(dir, sourceRoot);
    if (!web.generation) reason = "Web の世代が不明です";
    const needed =
      from !== to ||
      revision !== to ||
      web.updateAvailable ||
      hub.updateAvailable ||
      status()?.state === "failed";
    return { from, to, behind, reason, needed, web: web.generation, hub: hub.generation };
  }
  function reserve() {
    if (keyedLockHeld(dir, "start-hub") || pending(dir, "hub") || pending(dir, "web"))
      throw failure(4, "再起動中です");
    return acquireKeyedLock(dir, "upgrade", { attempts: 1 });
  }
  // Opening the menu must not reserve the restart controls while origin is slow.
  let checking: ReturnType<typeof inspect> | undefined;
  async function check() {
    if (keyedLockHeld(dir, "upgrade")) throw failure(4, "更新中です");
    checking ??= inspect().finally(() => {
      checking = undefined;
    });
    try {
      return await checking;
    } catch {
      throw failure(4, "origin/main を確認できませんでした");
    }
  }
  function start(plan: Plan, opId: string) {
    const release = reserve();
    const job: Job = { opId, to: plan.to, phase: "fetch", state: "pending" };
    function phase(value: Phase) {
      job.phase = value;
      save(job);
    }
    async function run() {
      try {
        phase("fetch");
        if (checking) await checking;
        const current = await inspect();
        if (
          current.reason ||
          current.from !== plan.from ||
          current.to !== plan.to ||
          current.web !== plan.web ||
          current.hub !== plan.hub
        )
          throw failure(4, "更新対象が変わりました");
        await git("merge", "--ff-only", plan.to);
        await buildUpgrade(cwd, env(), phase);
        if ((await git("rev-parse", "HEAD")) !== plan.to) throw failure(4, "HEAD changed");
        const { hub, web } = systemStatus(dir, sourceRoot);
        if (web.generation !== plan.web) throw failure(4, "Web changed");
        if (hub.generation !== plan.hub) {
          phase("hub");
          throw failure(4, "Hub changed");
        }
        if (hub.updateAvailable) {
          phase("hub");
          const op = await restart(dir, "hub", plan.hub);
          job.hubRestart = op.opId;
          if (!restartConfirmed(dir, op.opId, "hub", sourceRoot))
            throw failure(4, "Hub の新しい版を確認できませんでした");
        }
        // The Web process cannot wait for its own replacement. Its successor confirms
        // the generation handoff and the revision actually served, even after a reload.
        job.phase = "web";
        const request = prepareRestart(dir, "web", plan.web, opId);
        phase("web");
        request.dispatch();
      } catch {
        job.state = "failed";
        save(job);
      } finally {
        release();
      }
    }
    void run().catch(() => process.stderr.write("casm upgrade: could not record status\n"));
  }
  return { check, start, status };
}
