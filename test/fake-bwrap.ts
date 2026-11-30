#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (process.env.FAKE_BWRAP_LOG)
  appendFileSync(process.env.FAKE_BWRAP_LOG, `${JSON.stringify(args)}\n`);
const at = args.indexOf("--");
const result = spawnSync(args[at + 1]!, args.slice(at + 2), { stdio: "inherit", shell: false });
process.exitCode = result.status ?? 1;
