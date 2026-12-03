import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OpenRecord } from "../src/open-state.ts";
import type { SessionOutput } from "../src/run.ts";
import { cli, sandbox } from "./helpers.ts";

export const realFixture = JSON.parse(
  readFileSync(new URL("./fixtures/claude.agents-real-2.1.334.json", import.meta.url), "utf8"),
) as { bgStdout: string; agents: Array<{ id: string; sessionId: string }> };
export const SESSION = "abcd1234-1111-2222-3333-444455556666";

export function openBox(extra: NodeJS.ProcessEnv = {}) {
  const box = sandbox(extra);
  const agentsFile = join(box.root, "agents.json");
  Object.assign(box.env, {
    FAKE_AGENTS_FILE: agentsFile,
    CASM_OPEN_POLL_MS: "20",
    // Success paths return as soon as the session resolves, so a wide budget costs nothing and
    // keeps them green when parallel test files load the machine; tests that expect a timeout
    // set their own short budget.
    CASM_OPEN_RESOLVE_MS: "5000",
    CASM_OPEN_STATUS_TIMEOUT_MS: "3000",
  });
  const setAgents = (items: unknown): void => writeFileSync(agentsFile, JSON.stringify(items));
  // Makes the next `claude --bg` print bgId and lists it in `claude agents --json`.
  const arrange = (bgId = "abcd1234", sessionId = SESSION): void => {
    box.env.FAKE_CLAUDE_BG_STDOUT = `backgrounded · ${bgId}\n`;
    setAgents([{ id: bgId, sessionId, cwd: box.root, kind: "bg", name: "x", state: "running" }]);
  };
  const launches = () =>
    box.logs().filter((log) => log.command === "claude" && log.args[0] === "--bg");
  const agentCalls = () =>
    box.logs().filter((log) => log.command === "claude" && log.args[0] === "agents");
  const openFiles = (): string[] => {
    try {
      return readdirSync(join(box.dir, "open"));
    } catch {
      return [];
    }
  };
  return { box, setAgents, arrange, launches, agentCalls, openFiles };
}
export function record(overrides: Partial<OpenRecord> = {}): OpenRecord {
  return {
    schemaVersion: 1,
    kind: "open",
    casmId: "11111111-2222-4333-8444-555555555555",
    agent: "claude",
    nativeId: SESSION,
    aliases: [`claude:${SESSION}`],
    cwd: "/work",
    host: { type: "claude-bg", bgId: "abcd1234" },
    createdAt: 1,
    promptSha256: "0".repeat(64),
    promptFirstLine: "hi",
    origin: null,
    ...overrides,
  };
}

export async function spawnWorker(box: ReturnType<typeof openBox>["box"]): Promise<SessionOutput> {
  const result = await cli(box.env, [
    "spawn",
    "claude",
    "--read-only",
    "--cwd",
    box.root,
    "--",
    "w",
  ]);
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout) as SessionOutput;
}
