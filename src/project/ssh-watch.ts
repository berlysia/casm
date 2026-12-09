// One foreground wait command per Hub. Only operations that actually encountered
// an SSH error are suspended; unrelated repositories and local work keep moving.
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { signalGroup } from "../proc.ts";
import { setHubSsh } from "./runtime.ts";
import type { SshState } from "./types.ts";

export type SshGate = {
  blocked(key: string): boolean;
  wait(key: string, error: unknown): void;
};

function probe(command: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal) {
  return new Promise<number | string>((resolve) => {
    const child = spawn(command, args, { env, stdio: "ignore", detached: true });
    const kill = () => {
      if (child.pid) signalGroup(child.pid, "SIGKILL");
    };
    signal.addEventListener("abort", kill, { once: true });
    let error: string | undefined;
    child.once("error", (e: NodeJS.ErrnoException) => {
      error = e.code ?? e.message;
    });
    child.once("close", (code) => {
      signal.removeEventListener("abort", kill);
      resolve(error ?? code ?? -1);
    });
  });
}

export function sshWatcher(dir: string, env: NodeJS.ProcessEnv, wake: () => void) {
  const controller = new AbortController();
  const signal = controller.signal;
  const operations = new Map<string, Set<string>>();
  let state: SshState | null = null;
  let task: Promise<void> | undefined;
  let lastReady = 0;
  let monitorError: unknown;
  function publish() {
    setHubSsh(
      dir,
      state && {
        state,
        operations: Object.fromEntries(
          Array.from(operations, ([project, keys]) => [project, [...keys]]),
        ),
      },
    );
  }
  async function monitor(locked: SshState) {
    let watcher: SshState["watcher"] = "keys";
    let ms = 1000;
    // An agent can contain a different key. Rate-limit repeated successful probes.
    if (Date.now() - lastReady < 1000) await delay(1000, undefined, { signal });
    while (!signal.aborted) {
      locked.watcher = watcher;
      locked.command = watcher === "keys" ? "keys ssh unlock" : "ssh-add";
      publish();
      const code =
        watcher === "keys"
          ? await probe("keys", ["ssh", "wait"], env, signal)
          : await probe("ssh-add", ["-l"], env, signal);
      if (signal.aborted) return;
      if (code === 0) break;
      if (watcher === "keys") {
        watcher = "ssh-add";
        continue;
      }
      locked.watcher = "backoff";
      publish();
      await delay(ms, undefined, { signal });
      if (code === "ENOENT") break; // Neither probe is installed. Retry Git after backoff.
      ms = Math.min(30_000, ms * 2);
    }
    lastReady = Date.now();
    state = null;
    operations.clear();
    publish();
  }
  return {
    project(project: string): SshGate {
      return {
        blocked: (key) => operations.get(project)?.has(key) ?? false,
        wait(key, error) {
          if (signal.aborted) return;
          const keys = operations.get(project) ?? new Set<string>();
          keys.add(key);
          operations.set(project, keys);
          state ??= {
            locked: true,
            watcher: "keys",
            command: "keys ssh unlock",
            since: new Date().toISOString(),
            error: String(error instanceof Error ? error.message : error).slice(0, 600),
          };
          publish();
          task ??= monitor(state)
            .catch((cause) => {
              if (!signal.aborted) monitorError = cause;
            })
            .finally(() => {
              task = undefined;
              if (!signal.aborted) wake();
            });
        },
      };
    },
    check() {
      if (monitorError) throw monitorError;
    },
    abort: () => controller.abort(),
    async stop() {
      controller.abort();
      try {
        await task;
      } finally {
        operations.clear();
        state = null;
        publish();
      }
    },
  };
}
