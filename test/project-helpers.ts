import assert from "node:assert/strict";
import { request } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import type { Socket } from "node:net";
import { duplexPair } from "node:stream";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initProject, listProjects, readEvents } from "../src/project/store.ts";
import { signalGroup } from "../src/proc.ts";
import { processMatches } from "../src/state.ts";
import { initGitRepo, sandbox } from "./helpers.ts";

export function projectBox(
  extra: NodeJS.ProcessEnv = {},
  options: { coordinator?: string; agents?: string[]; ps?: "required" | "optional" } = {},
) {
  const { ps, ...projectOptions } = options;
  const box = sandbox(
    { CASM_HUB_POLL_MS: "20", CASM_LOCK_SETTLE_MS: "0", ...extra },
    false,
    ps === undefined ? {} : { ps },
  );
  const repo = join(box.root, "repo");
  mkdirSync(repo);
  initGitRepo(repo, box.env);
  initProject(box.dir, { name: "demo", repo, ...projectOptions });
  const resultFile = join(box.root, "result.txt");
  const setResult = (text: string): void => writeFileSync(resultFile, text);
  const env: NodeJS.ProcessEnv = { ...box.env, FAKE_RESULT_FILE: resultFile };
  // A check runner records verify.finished before it drops the ledger lock and exits. On a loaded
  // host it can still be writing in the box while cleanup removes it (ENOTEMPTY), so stop it first.
  const cleanup = (): void => {
    try {
      const runners: { pid: number; start: string }[] = [];
      for (const name of listProjects(box.dir, "all")) {
        let events: ReturnType<typeof readEvents>;
        try {
          events = readEvents(box.dir, name);
        } catch {
          continue; // A test may leave a project without a readable ledger.
        }
        for (const e of events)
          if (
            e.kind === "verify.started" &&
            typeof e.pid === "number" &&
            typeof e.pidStart === "string"
          )
            runners.push({ pid: e.pid, start: e.pidStart });
      }
      const alive = runners.filter((r) => processMatches(r.pid, r.start));
      for (const r of alive) signalGroup(r.pid, "SIGKILL");
      const deadline = Date.now() + 2000;
      while (alive.some((r) => processMatches(r.pid, r.start)) && Date.now() < deadline);
    } finally {
      box.cleanup();
    }
  };
  return { ...box, repo, resultFile, setResult, env, cleanup };
}
export const human = { stdin: true, stderr: true };
export const noTty = { stdin: false, stderr: false };
import { sessions } from "../src/run.ts";
import { sleep } from "../src/proc.ts";
import { lockOwnerAlive } from "../src/state.ts";
// A worker saves its record as finished before it drops its session lock, so a resume right
// after the status changes can still find the lock held (exit 4) and the hub skips that sweep.
function lockHeld(dir: string): boolean {
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.startsWith("lock-"));
  } catch {
    return false;
  }
  return names.some((name) => {
    try {
      const owner = JSON.parse(readFileSync(join(dir, name), "utf8")) as {
        pid: number;
        start: string | null;
      };
      return lockOwnerAlive(owner.pid, owner.start);
    } catch {
      return false;
    }
  });
}

// Waits until no worker in the box is running or still holds its session lock.
export async function settle(dir: string, timeout = 10_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (sessions(dir).some((record) => record.status === "running") || lockHeld(dir)) {
    if (Date.now() > deadline) throw new Error("workers did not finish");
    await sleep(10);
  }
}
export const hubOnce = { project: "demo", once: true, maxConcurrent: 3 };

// Exercise Node's HTTP parser and the authenticated route over an in-memory connection.
export async function webJson(server: Server, path: string, body?: unknown) {
  const [client, peer] = duplexPair();
  server.emit("connection", peer);
  try {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      request(
        {
          path,
          method: body === undefined ? "GET" : "POST",
          headers: {
            host: "hub.test",
            "tailscale-user-login": "owner",
            connection: "close",
            ...(body === undefined
              ? {}
              : { origin: "https://hub.test", "content-type": "application/json" }),
          },
          createConnection: () => client as Socket,
        },
        resolve,
      )
        .on("error", reject)
        .end(body === undefined ? undefined : JSON.stringify(body));
    });
    const chunks: Buffer[] = [];
    for await (const chunk of response) chunks.push(chunk);
    assert.equal(response.statusCode, 200, Buffer.concat(chunks).toString());
    return JSON.parse(Buffer.concat(chunks).toString());
  } finally {
    client.destroy();
    peer.destroy();
  }
}
