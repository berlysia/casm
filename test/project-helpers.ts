import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initProject } from "../src/project/store.ts";
import { initGitRepo, sandbox } from "./helpers.ts";

export function projectBox(
  extra: NodeJS.ProcessEnv = {},
  options: { coordinator?: string; agents?: string[] } = {},
) {
  const box = sandbox({ CASM_HUB_POLL_MS: "20", CASM_LOCK_SETTLE_MS: "0", ...extra });
  const repo = join(box.root, "repo");
  mkdirSync(repo);
  initGitRepo(repo, box.env);
  initProject(box.dir, { name: "demo", repo, ...options });
  const resultFile = join(box.root, "result.txt");
  const setResult = (text: string): void => writeFileSync(resultFile, text);
  return { ...box, repo, resultFile, setResult, env: { ...box.env, FAKE_RESULT_FILE: resultFile } };
}
export const human = { stdin: true, stderr: true };
export const noTty = { stdin: false, stderr: false };
import { sessions } from "../src/run.ts";
import { sleep } from "../src/proc.ts";
// Waits until no worker in the box is running.
export async function settle(dir: string, timeout = 10_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (sessions(dir).some((record) => record.status === "running")) {
    if (Date.now() > deadline) throw new Error("workers did not finish");
    await sleep(10);
  }
}
export const hubOnce = { project: "demo", once: true, maxConcurrent: 3 };
