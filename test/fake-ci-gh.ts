#!/usr/bin/env node
// Fake GitHub's Actions API for the hub's CI watch: runs and jobs come from files the test writes.
import { appendFileSync, existsSync, readFileSync, writeSync } from "node:fs";

const args = process.argv.slice(2);
const dir = process.env.FAKE_CI!;
appendFileSync(dir + "/calls", JSON.stringify(args) + "\n");
if (existsSync(dir + "/error")) {
  writeSync(2, readFileSync(dir + "/error", "utf8"));
  process.exit(1);
}
if (args[0] === "run" && args[1] === "list") writeSync(1, readFileSync(dir + "/runs.json", "utf8"));
else if (args[0] === "run" && args[1] === "view" && args.includes("--log-failed")) {
  if (existsSync(dir + "/log-error")) {
    writeSync(2, readFileSync(dir + "/log-error", "utf8"));
    process.exit(1);
  }
  if (existsSync(dir + "/log")) writeSync(1, readFileSync(dir + "/log", "utf8"));
} else if (args[0] === "run" && args[1] === "view")
  writeSync(1, existsSync(dir + "/jobs.json") ? readFileSync(dir + "/jobs.json", "utf8") : '{"jobs":[]}');
else process.exit(2);
