import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prepareDarwinAgy } from "../src/agy-darwin.ts";
import { sandboxed } from "../src/sandbox.ts";
import { ensureState } from "../src/state.ts";
import { sandbox } from "./helpers.ts";
import { inSandbox } from "./requirements.ts";

// Open existing fixtures without create/truncate. An ineffective profile must
// fail the check without modifying anything outside the simulated worktree.
const probe = `
  const fs = require("node:fs");
  const open = path => fs.closeSync(fs.openSync(path, fs.constants.O_WRONLY));
  open("inside");
  for (const path of process.argv.slice(1)) {
    try { open(path); process.exit(2); }
    catch (err) { if (!["EPERM", "EACCES"].includes(err.code)) throw err; }
  }
  console.log("confined");
`;

export function measureSeatbelt() {
  if (process.platform !== "darwin") return null;
  const box = sandbox({}, false, { ps: "optional" });
  try {
    return measure(box);
  } finally {
    box.cleanup();
  }
}

function measure(box: ReturnType<typeof sandbox>) {
  const dir = ensureState(box.dir);
  const cwd = join(dir, "worktrees", "one");
  const auth = join(box.root, ".gemini", "antigravity-cli");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(auth, { recursive: true });
  const outside = join(box.root, "outside");
  const fake = join(auth, "antigravity-oauth-token");
  for (const path of [join(cwd, "inside"), outside, fake]) writeFileSync(path, "fixture");
  const host = { HOME: box.root, PATH: "/usr/bin:/bin" };
  const { plan, env } = prepareDarwinAgy(host, dir, "one", cwd);
  const options = { cwd, env, timeout: 2000, encoding: "utf8" as const };
  const args = ["-e", probe, outside, fake];
  // Both negative controls must be writable without Seatbelt.
  for (const path of [outside, fake]) {
    const control = spawnSync(process.execPath, ["-e", probe, path], options);
    assert.equal(control.status, 2, control.stderr);
  }
  const ms: number[] = [];
  for (let i = 0; i < 20; i++) {
    const start = performance.now();
    const launch = sandboxed(plan, process.execPath, args);
    const result = spawnSync(launch.command, launch.args, options);
    const elapsed = performance.now() - start;
    if (
      i === 0 &&
      inSandbox(process.env) &&
      result.status === 71 &&
      result.stderr.includes("sandbox_apply: Operation not permitted")
    )
      return null;
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "confined");
    ms.push(elapsed);
  }
  ms.sort((a, b) => a - b);
  const median = (ms[9]! + ms[10]!) / 2;
  return { count: ms.length, median, max: ms.at(-1)! };
}
