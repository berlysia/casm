#!/usr/bin/env node
// script(1) stand-in for claude-cloud: the Linux form (-q -e -c <string> <file>) runs the string
// with /bin/sh, as the real one does; the macOS form (-q <file> <argv…>) runs the argv.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

for (const key of ["CLOUD_JOB", "CLOUD_CLAUDE", "CLOUD_NAME", "CLOUD_PROMPT"]) {
  assert(process.env["CASM_" + key]);
  assert.equal(process.env["PEDUM_" + key], process.env["CASM_" + key]);
}

const args = process.argv.slice(2);
if (process.env.FAKE_SCRIPT_LOG)
  appendFileSync(process.env.FAKE_SCRIPT_LOG, `${JSON.stringify(args)}\n`);
const c = args.indexOf("-c");
const result =
  c >= 0
    ? spawnSync("/bin/sh", ["-c", args[c + 1]!], { stdio: "inherit" })
    : spawnSync(args[2]!, args.slice(3), { stdio: "inherit" });
process.exitCode = result.status ?? 1;
