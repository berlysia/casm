import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../docs/check-agy-darwin.zsh", import.meta.url));
const zsh = "/bin/zsh";

test("macOS agy wrapper reports exit once without changing the revision", {
  skip: process.platform !== "darwin",
}, () => {
  const source = readFileSync(script, "utf8");
  for (const scenario of ["clean", "dirty", "mismatch", "probe-error"]) {
    const result = spawnSync(zsh, [
      "-f",
      "-c",
      `
      function git() {
        case "$*" in
          "rev-parse --verify "*) echo expected ;;
          "rev-parse HEAD") echo "$TEST_HEAD" ;;
          "status --porcelain") echo "$TEST_CHANGES" ;;
          *) return 9 ;;
        esac
      }
      function node() { echo "MOCK $*"; return "$TEST_EXIT"; }
      ${source}
      `,
      script,
      "test-branch",
    ], {
      encoding: "utf8",
      env: {
        PATH: "/usr/bin:/bin",
        TEST_HEAD: scenario === "mismatch" ? "other" : "expected",
        TEST_CHANGES: scenario === "dirty" ? " M file" : "",
        TEST_EXIT: scenario === "probe-error" ? "42" : "0",
      },
    });
    const blocked = scenario === "dirty" || scenario === "mismatch";
    assert.equal(result.status, blocked ? 1 : scenario === "probe-error" ? 42 : 0, result.stdout);
    assert.equal(result.stdout.includes("MOCK docs/check-agy-darwin.ts probe"), !blocked);
    assert.equal(result.stdout.match(/^EXIT /gm)?.length, 1);
    assert.match(result.stdout.trim().split("\n").at(-1)!, /^EXIT \d+ .*\d+:\d+:\d+ .+/);
    if (!blocked) assert.match(result.stdout, /^HEAD expected$/m);
  }
});
