// Host-only fixture for a real agy conversation. No remote, user Git config or dependencies.
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function cliCheckout(root: string, cwd: string) {
  const repo = join(root, "source");
  mkdirSync(repo);
  const git = (...args: string[]) => {
    const result = spawnSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: repo,
      env: { PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_NOSYSTEM: "1" },
      stdio: "ignore",
    });
    if (result.status !== 0) throw new Error("一時リポジトリを準備できませんでした");
  };
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "seed"), "fixture\n");
  git("add", "seed");
  git("-c", "user.name=probe", "-c", "user.email=probe@example.invalid", "commit", "-qm", "seed");
  git("worktree", "add", "-qb", "probe", cwd);
  writeFileSync(join(cwd, "package.json"), JSON.stringify({
    private: true, scripts: { proof: "node mark.cjs pnpm" },
  }));
  writeFileSync(join(cwd, "mark.cjs"),
    "require('node:fs').writeFileSync(process.argv[2]+'.ok','OK',{flag:'wx'})");
  return () => readdirSync(repo).sort().join(",") === ".git,seed";
}

export function cliCommand(stage: string) {
  if (stage === "first")
    return "git --no-optional-locks status --porcelain > status.txt && git archive --output=git.tar HEAD && node mark.cjs node";
  if (stage === "resume")
    return "npm_config_offline=true pnpm run proof && /bin/zsh -fc 'printf OK > zsh.ok'";
  throw new Error("unknown CLI stage");
}

// Run only inside Seatbelt. Do not follow symlinks or publish any file contents.
export const cliMarkers = `
  const fs = require("node:fs");
  const assert = require("node:assert/strict");
  function regular(name) {
    const stat = fs.lstatSync(name);
    assert(stat.isFile() && stat.nlink === 1 && stat.size > 0);
  }
  regular("status.txt");
  regular("git.tar");
  assert(fs.readFileSync("status.txt","utf8").includes("package.json"));
  assert(fs.readFileSync("git.tar").includes(Buffer.from("seed")));
  for (const name of ["node.ok","pnpm.ok","zsh.ok"]) {
    if (process.argv[1] === "first" && name !== "node.ok") {
      assert(!fs.lstatSync(name, {throwIfNoEntry:false}));
      continue;
    }
    regular(name);
    assert.equal(fs.readFileSync(name,"utf8"),"OK");
  }
`;
