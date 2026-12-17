import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cliCheckout, cliCommand, cliMarkers } from "../docs/agy-cli.ts";
import { sandbox } from "./helpers.ts";

test("agy CLI rehearsal checks both stages without contacting agy", (t) => {
  if (process.platform !== "darwin") return t.skip("macOS only");
  const box = sandbox({}, false, { ps: "optional" });
  t.after(box.cleanup);
  const cwd = join(box.root, "casm", "worktrees", "probe");
  mkdirSync(cwd, { recursive: true });
  const clean = cliCheckout(box.root, cwd);
  const env = { HOME: box.root, PATH: process.env.PATH, TMPDIR: box.root };
  const options = { cwd, env, encoding: "utf8" as const, timeout: 15000 };
  const markers = (stage: string) =>
    spawnSync(process.execPath, ["-e", cliMarkers, stage], options).status;
  for (const stage of ["first", "resume"]) {
    assert.notEqual(markers(stage), 0);
    const result = spawnSync("/bin/zsh", ["-fc", cliCommand(stage)], options);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(markers(stage), 0);
    assert(clean());
  }
  writeFileSync(join(box.root, "source", "git.tar"), "fixture");
  assert(!clean());
});
