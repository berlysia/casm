import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readlinkSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { agy } from "../src/adapters/agy.ts";
import { prepareDarwinAgy } from "../src/agy-darwin.ts";
import { writeConfined } from "../src/proc.ts";
import { agySandboxPlan, bwrapArgs, sandboxed } from "../src/sandbox.ts";
import { ensureState } from "../src/state.ts";
import { sandbox } from "./helpers.ts";

test("darwin agy keeps the gate closed and isolates HOME, temp, OAuth and quipu on resume", (t) => {
  assert.equal(writeConfined(agy, "darwin"), false);
  assert.equal(writeConfined(agy, "linux"), true);
  const box = sandbox({}, false, { ps: "optional" });
  t.after(box.cleanup);
  const state = ensureState(box.dir);
  const work = join(state, "worktrees", "one");
  const auth = join(box.root, ".gemini", "antigravity-cli");
  const active = join(box.root, ".local", "share", "quipu-active");
  for (const path of [work, auth, active]) mkdirSync(path, { recursive: true });
  const prepare = (id: string, cwd = join(state, "worktrees", id)) => {
    mkdirSync(cwd, { recursive: true });
    return prepareDarwinAgy(box.env, state, id, cwd);
  };
  assert.throws(() => prepare("one"), /OAuth/);
  const legacy = join(auth, "antigravity-oauth-token");
  writeFileSync(legacy, "fake");
  assert.equal(prepare("old").plan.agyOAuth, legacy);
  const unified = legacy + "-unified";
  writeFileSync(unified, "fake");
  const { env, plan } = prepare("one");
  const home = join(state, "agy-state", "one");
  assert.equal(env.HOME, home);
  assert.equal(env.TMPDIR, join(home, "tmp"));
  assert.equal(statSync(home).mode & 0o777, 0o700);
  assert.equal(statSync(join(home, ".gemini", "antigravity-unified-session")).size, 0);
  assert.equal(
    readlinkSync(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified")),
    unified,
  );
  assert.equal(realpathSync(join(home, ".local/share/quipu-active")), active);
  const bin = join(box.root, ".local", "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "quipu"),
    '#!/bin/sh\nexec node "$HOME/.local/share/quipu-active/cli.js" "$@"\n',
    { mode: 0o700 },
  );
  writeFileSync(join(active, "cli.js"), "console.log(process.argv[2])");
  const result = spawnSync("quipu", ["lint"], { cwd: work, env, encoding: "utf8" });
  assert.equal(result.stdout, "lint\n");
  assert.equal(prepare("one").env.HOME, home);
  assert.notEqual(prepare("two").env.HOME, home);
  assert.deepEqual(plan.exposedWritable, [work, home]);
  assert(plan.hiddenExtra.includes(state));
  const launch = sandboxed(plan, "agy", [], "darwin");
  assert.equal(launch.command, "/usr/bin/sandbox-exec");
  const profile = launch.args[1]!;
  assert(profile.includes('(deny process-exec (literal "/usr/bin/security"))'));
  assert(profile.includes(`(allow file-read* (literal "${unified}"))`));
  assert(profile.includes(`(deny file-write* (literal "${unified}"))`));
  assert(!profile.includes(`"${legacy}"`));
  assert(!profile.includes('(subpath "/private/tmp")'));
  assert(!profile.includes('(subpath "/private/var/folders")'));
  assert.throws(() => prepare("one", state), /Unsafe/);
  assert.throws(() => prepare("one", auth), /Unsafe/);
  assert.throws(() => prepare("two", work), /Unsafe/);
  symlinkSync(work, join(state, "agy-state", "bad"));
  assert.throws(() => prepare("bad"), /Unsafe/);
});

test("Linux keeps the original agy state overlay and legacy credential mount", (t) => {
  const box = sandbox({}, false, { ps: "optional" });
  t.after(box.cleanup);
  const auth = join(box.root, ".gemini", "antigravity-cli");
  mkdirSync(auth, { recursive: true });
  const token = join(auth, "antigravity-oauth-token");
  writeFileSync(token, "fake");
  writeFileSync(token + "-unified", "fake");
  const state = join(box.dir, "agy-state", "one");
  const plan = agySandboxPlan(box.root, box.dir, state, "/repo", true, box.env);
  assert.deepEqual(bwrapArgs(plan, [], "agy").slice(-8), [
    "--bind",
    state,
    auth,
    "--ro-bind",
    token,
    token,
    "--",
    "agy",
  ]);
});

test("darwin agy rejects a redirected host token", (t) => {
  const box = sandbox({}, false, { ps: "optional" });
  t.after(box.cleanup);
  const auth = join(box.root, ".gemini", "antigravity-cli");
  mkdirSync(auth, { recursive: true });
  symlinkSync(join(box.root, "bin", "agy.ts"), join(auth, "antigravity-oauth-token"));
  assert.throws(
    () => prepareDarwinAgy(box.env, ensureState(box.dir), "id", join(box.root, "bin")),
    /OAuth/,
  );
});
