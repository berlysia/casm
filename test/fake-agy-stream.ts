#!/usr/bin/env node
// Stand-in for `agy --remote-control --input-format stream-json --output-format stream-json -p=`.
// Event shapes follow test/fixtures/agy.stream-json-1.5.22.jsonl (checked by open-agy-send.test.ts).
// FAKE_AGY_LOG gets the argv and every stdin line. Switches:
//   FAKE_AGY_NO_ID=1       never report a conversation id
//   FAKE_AGY_EXIT_EARLY=1  print "boom" to stderr and exit 1 on the first line
//   FAKE_AGY_FLOOD=<n>     print n bytes of newline-terminated noise after init
//   FAKE_AGY_NOLF=<n>      print n bytes with no newline, then stay silent
//   FAKE_AGY_IGNORE_TERM=1 ignore SIGTERM
//   FAKE_AGY_ID            conversation id (default FAKE_CONVERSATION)
import {
  appendFileSync,
  chmodSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { OpenRecord } from "../src/open-state.ts";

export const FAKE_CONVERSATION = "00000000-0000-0000-0000-000000000001";
const FAKE_PATH = fileURLToPath(import.meta.url);

// One turn as agy prints it, trimmed to the keys the fixture keeps.
export function fakeTurn(turn: number, id: string | null): string[] {
  const lines: unknown[] = [];
  if (turn === 1 && id !== null)
    lines.push({ event: "init", conversation_id: id, init: { cwd: process.cwd(), tools: [] } });
  const step = (index: number, type: string) => ({
    event: "step_update",
    step_update: {
      ...(id === null ? {} : { conversation_id: id }),
      step_index: index,
      state: "DONE",
      step_type: type,
    },
  });
  lines.push(step(2 * (turn - 1), "user_input"), step(2 * (turn - 1) + 1, "agent_response"));
  lines.push({
    event: "result",
    result: {
      ...(id === null ? {} : { conversation_id: id }),
      status: "SUCCESS",
      num_turns: turn,
    },
  });
  return lines.map((line) => `${JSON.stringify(line)}\n`);
}

function log(entry: unknown): void {
  if (process.env.FAKE_AGY_LOG)
    appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify(entry)}\n`);
}
function out(text: string): Promise<void> {
  return new Promise((resolve) => process.stdout.write(text, () => resolve()));
}
function main(): void {
  log({ argv: process.argv.slice(2), pid: process.pid });
  if (process.env.FAKE_AGY_IGNORE_TERM === "1") process.on("SIGTERM", () => {});
  const id =
    process.env.FAKE_AGY_NO_ID === "1" ? null : (process.env.FAKE_AGY_ID ?? FAKE_CONVERSATION);
  let turn = 0;
  const handle = async (line: string): Promise<void> => {
    log({ line });
    turn += 1;
    if (process.env.FAKE_AGY_EXIT_EARLY === "1" && turn === 1) {
      process.stderr.write("boom\n", () => process.exit(1));
      await new Promise(() => {});
    }
    const nolf = Number(process.env.FAKE_AGY_NOLF ?? "0");
    if (nolf > 0 && turn === 1) {
      await out("x".repeat(nolf));
      return;
    }
    const lines = fakeTurn(turn, id);
    const flood = Number(process.env.FAKE_AGY_FLOOD ?? "0");
    if (turn === 1) {
      if (lines[0]!.includes('"init"')) await out(lines.shift()!);
      const noise = `${JSON.stringify({ event: "noise", pad: "n".repeat(990) })}\n`;
      for (let written = 0; written < flood;) {
        const count = Math.min(64, Math.ceil((flood - written) / noise.length));
        await out(noise.repeat(count));
        written += count * noise.length;
      }
    }
    for (const text of lines) await out(text);
  };
  let pending = "";
  let chain: Promise<void> = Promise.resolve();
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    pending += chunk;
    const lines = pending.split("\n");
    pending = lines.pop()!;
    for (const line of lines) chain = chain.then(() => handle(line));
  });
  // Closing stdin is how agy is told to finish; a host that lets go of it leaves no agy behind.
  process.stdin.on("end", () => void chain.then(() => process.exit(0)));
}
if (import.meta.main) main();

export function installFakeAgy(bin: string): void {
  const path = join(bin, "agy");
  rmSync(path, { force: true });
  // exec, so the process that holds the command line (and receives signals) is node itself.
  writeFileSync(path, `#!/bin/sh\nexec node ${FAKE_PATH} "$@"\n`);
  chmodSync(path, 0o755);
}
export type AgyLogEntry = { argv?: string[]; pid?: number; line?: string };
export function agyLog(env: NodeJS.ProcessEnv): AgyLogEntry[] {
  try {
    return readFileSync(env.FAKE_AGY_LOG!, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as AgyLogEntry);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
export const agyLines = (env: NodeJS.ProcessEnv): string[] =>
  agyLog(env).flatMap((entry) => (entry.line === undefined ? [] : [entry.line]));
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
export async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error("timed out waiting for a condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// A sandbox whose `agy` is this fake, with short host waits. Hosts outlive their `casm open`, so
// stop() ends them before the sandbox is removed.
export async function agyBox(extra: NodeJS.ProcessEnv = {}) {
  const { sandbox } = await import("./helpers.ts");
  const { listOpenRecords } = await import("../src/open-state.ts");
  const box = sandbox({
    CASM_AGY_HOST_READ_TIMEOUT_MS: "300",
    CASM_AGY_HOST_KILL_GRACE_MS: "300",
    ...extra,
  });
  box.env.FAKE_AGY_LOG = join(box.root, "agy-log");
  installFakeAgy(box.bin);
  const records = (): OpenRecord[] => {
    try {
      return listOpenRecords(box.dir);
    } catch {
      return [];
    }
  };
  const stop = async (): Promise<void> => {
    for (const record of records()) {
      if (record.host.type !== "agy-host") continue;
      try {
        process.kill(record.host.pid, "SIGTERM");
      } catch {
        // Already gone.
      }
      try {
        await waitFor(() => !alive((record.host as { pid: number }).pid), 1500);
      } catch {
        try {
          process.kill(record.host.pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
    box.cleanup();
  };
  const recordFiles = (): string[] => {
    try {
      return readdirSync(join(box.dir, "open")).filter((name) =>
        /^[0-9a-f-]{36}\.json$/.test(name),
      );
    } catch {
      return [];
    }
  };
  return { box, records, recordFiles, stop };
}
// pids of processes whose command line contains every needle (hosts that left no record).
export function processesMatching(...needles: string[]): number[] {
  const listing = spawnSync("ps", ["-axo", "pid=,args="], { encoding: "utf8" }).stdout;
  return listing
    .split("\n")
    .filter((line) => needles.every((needle) => line.includes(needle)))
    .map((line) => Number(line.trim().split(/\s+/)[0]))
    .filter((pid) => Number.isSafeInteger(pid) && pid !== process.pid);
}
