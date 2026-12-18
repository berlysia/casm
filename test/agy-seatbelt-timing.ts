import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkDarwinAgy, prepareDarwinAgy } from "../src/agy-darwin.ts";
import { ensureState } from "../src/state.ts";
import { sandbox } from "./helpers.ts";
import { inSandbox } from "./requirements.ts";

export function measureSeatbelt() {
  if (process.platform !== "darwin" || inSandbox(process.env)) return null;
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
  writeFileSync(join(auth, "antigravity-oauth-token"), "fixture");
  const host = { HOME: box.root, PATH: "/usr/bin:/bin" };
  const { plan } = prepareDarwinAgy(host, dir, "one", cwd);
  const ms: number[] = [];
  for (let i = 0; i < 20; i++) {
    const start = performance.now();
    const ok = checkDarwinAgy(plan, cwd);
    ms.push(performance.now() - start);
    assert.equal(ok, true, "Seatbelt preflight failed");
  }
  ms.sort((a, b) => a - b);
  const median = (ms[9]! + ms[10]!) / 2;
  return { count: ms.length, median, max: ms.at(-1)! };
}
