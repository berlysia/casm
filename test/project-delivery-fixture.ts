import { chmodSync, copyFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readRecord } from "../src/state.ts";
import { readEvents } from "../src/project/store.ts";
import { close } from "../src/project/human.ts";
import { newThread, threadView } from "../src/project/thread.ts";
import { prepareDelivery, resumeDeliveries } from "../src/project/delivery.ts";
import { git, IDENTITY } from "./helpers.ts";
import { human, projectBox, settle } from "./project-helpers.ts";

export async function fixture(t: { after(fn: () => void): void }, first = "") {
  const box = projectBox(IDENTITY);
  t.after(box.cleanup);
  const bare = join(box.root, "upstream.git");
  git(box.root, "init", "--bare", "--initial-branch=trunk", bare);
  git(box.repo, "remote", "add", "origin", bare);
  git(box.repo, "push", "origin", "HEAD:refs/heads/trunk");
  const local = git(box.repo, "rev-parse", "HEAD");
  const other = join(box.root, "maintainer");
  git(box.root, "clone", bare, other);
  const advance = (file: string) => {
    writeFileSync(join(other, file), "upstream\n");
    git(other, "add", file);
    git(other, "commit", "-m", "advance default");
    git(other, "push", "origin", "trunk");
    return git(other, "rev-parse", "HEAD");
  };
  const initial = advance("upstream");
  git(box.repo, "switch", "-c", "old");
  git(box.repo, "commit", "--allow-empty", "-m", "only on old");
  writeFileSync(join(box.repo, ".gitkeep"), "dirty\n");
  const fake = join(box.bin, "gh.ts");
  symlinkSync(fake, join(box.bin, "gh"));
  copyFileSync(new URL("./fake-delivery-gh.ts", import.meta.url), fake);
  chmodSync(fake, 0o700);
  const env = { ...box.env, FAKE_ORIGIN: bare, FAKE_WRITE: "out.txt" };
  box.setResult(first + '@casm {"kind":"state","state":"review_ready"}');
  const { thread, casmId } = await newThread(box.dir, env, {
    project: "demo",
    origin: "human",
    agent: "codex",
    brief: "write",
    title: "出力ファイルを追加",
    mode: "worktree",
  });
  await settle(box.dir);
  const tree = readRecord(box.dir, casmId).worktree!;
  const view = () => threadView(box.dir, "demo", thread);
  const events = () => readEvents(box.dir, "demo");
  const plan = () => prepareDelivery(box.dir, "demo", thread, env);
  const approve = (id: string) =>
    close(box.dir, "demo", thread, "adopted", env, human, { planId: id });
  const run = (over: NodeJS.ProcessEnv = {}) =>
    resumeDeliveries(box.dir, "demo", [view()], { ...env, ...over });
  const remote = () => git(box.repo, "ls-remote", "origin", "refs/heads/" + tree.branch);
  return {
    ...box,
    bare,
    other,
    local,
    initial,
    env,
    thread,
    casmId,
    tree,
    advance,
    view,
    events,
    plan,
    approve,
    run,
    remote,
  };
}
