#!/usr/bin/env node
// Fake GitHub's side of a merge. Its refs and PR metadata live in the fixture's bare origin.
import { execFileSync } from "node:child_process";
import { appendFileSync, writeSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [type, command, ...args] = process.argv.slice(2);
const arg = (key: string) => args[args.indexOf(key) + 1]!;
const bare = process.env.FAKE_ORIGIN!;
const git = (...argv: string[]) =>
  execFileSync("git", ["--git-dir=" + bare, ...argv], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const pulls = readdirSync(bare)
  .filter((name) => /^pull-\d+\.json$/.test(name))
  .map((name) => JSON.parse(readFileSync(join(bare, name), "utf8")));
const number =
  command === "create" ? Math.max(6, ...pulls.map((p) => p.number)) + 1 : Number(args[0]);
const file = join(bare, "pull-" + number + ".json");
const pull = pulls.find((p) => p.number === number);
if (pull && process.env.PR_REFRESH)
  pull.headRefOid = git("rev-parse", "refs/heads/" + pull.headRefName);
const matching = pulls.filter(
  (p) => p.state === "OPEN" && p.headRefName === arg("--head") && p.baseRefName === arg("--base"),
);
appendFileSync(join(bare, "calls"), JSON.stringify([type, command, ...args]) + "\n");
if (type !== "pr") throw Error("expected gh pr");
if (command === "list") writeSync(1, JSON.stringify(matching));
else if (command === "create") {
  if (matching.length) throw Error("duplicate PR");
  if (process.env.REFUSE_CREATE) {
    writeSync(2, "PR creation disabled");
    process.exit(1);
  }
  writeFileSync(
    file,
    JSON.stringify({
      number,
      title: arg("--title"),
      body: arg("--body"),
      state: "OPEN",
      headRefName: arg("--head"),
      baseRefName: arg("--base"),
      headRefOid: git("rev-parse", "refs/heads/" + arg("--head")),
      isCrossRepository: false,
    }),
  );
} else if (command === "view") {
  writeSync(
    1,
    JSON.stringify({
      ...pull,
      mergeStateStatus: process.env.PR_BEHIND
        ? "BEHIND"
        : process.env.WAIT_CHECKS
          ? "BLOCKED"
          : "CLEAN",
      reviewDecision: "",
    }),
  );
} else if (command === "checks") {
  if (!args.includes("--required")) throw Error("expected required checks");
  if (process.env.FAIL_CHECKS) {
    writeSync(1, JSON.stringify([{ name: "build", bucket: "fail" }]));
    process.exit(1);
  }
  if (process.env.WAIT_CHECKS) {
    writeSync(1, JSON.stringify([{ name: "build", bucket: "pending" }]));
    process.exit(8);
  }
  writeSync(2, "no required checks reported on this branch");
  process.exit(1);
} else if (command === "merge") {
  if (
    !args.includes("--merge") ||
    arg("--match-head-commit") !== pull.headRefOid ||
    process.env.WAIT_CHECKS
  )
    throw Error("unsigned merge");
  if (process.env.REFUSE_MERGE) {
    writeSync(2, "only squash allowed");
    process.exit(1);
  }
  const ref = "refs/heads/" + pull.baseRefName;
  const base = git("rev-parse", ref);
  const head = git("rev-parse", "refs/heads/" + pull.headRefName);
  if (head !== pull.headRefOid) throw Error("head changed");
  const tree = git("merge-tree", "--write-tree", base, head);
  const commit = git(
    "commit-tree",
    tree,
    "-p",
    base,
    "-p",
    head,
    "-m",
    arg("--subject"),
    "-m",
    arg("--body"),
  );
  git("update-ref", ref, commit, base);
  writeFileSync(file, JSON.stringify({ ...pull, state: "MERGED", mergeCommit: { oid: commit } }));
  if (process.env.REPLACE_BRANCH) git("update-ref", "refs/heads/" + pull.headRefName, commit, head);
} else throw Error("unexpected gh command " + command);
