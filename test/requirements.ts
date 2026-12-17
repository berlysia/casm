import { spawnSync } from "node:child_process";
import { mkdtempSync, rmdirSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function inSandbox(env: NodeJS.ProcessEnv): boolean {
  if (env.CASM_TEST_ENV === "host") return false;
  if (env.CASM_TEST_ENV === "sandbox") return true;
  if (env.CASM_TEST_ENV !== undefined) {
    throw new Error("CASM_TEST_ENV must be sandbox or host");
  }
  return (
    env.CODEX_SANDBOX === "seatbelt" ||
    env.SANDBOX_RUNTIME === "1" ||
    env.CLAUDE_CODE_SANDBOX === "1"
  );
}

function denied(error: unknown): false {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "EACCES" || code === "EPERM") return false;
  throw error;
}

async function listen(unix: boolean) {
  const dir = unix ? mkdtempSync(join(tmpdir(), "casm-")) : undefined;
  const server = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      if (dir) server.listen(join(dir, "s"), resolve);
      else server.listen(0, "127.0.0.1", resolve);
    });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return true;
  } catch (error) {
    return denied(error);
  } finally {
    if (dir) rmdirSync(dir);
  }
}

function canRunPs(command: string, args: string[]) {
  // Neither form is intercepted by sandbox-process.ts.
  const result = spawnSync(command, args, { stdio: "ignore" });
  if (result.error) return denied(result.error);
  return true;
}

const probes = {
  "unix-listen": () => listen(true),
  "tcp-listen": () => listen(false),
  "/tmp": () => {
    let dir: string;
    try {
      dir = mkdtempSync("/tmp/casm-probe-");
    } catch (error) {
      return denied(error);
    }
    rmdirSync(dir);
    return true;
  },
  // processStart reads /proc directly on Linux.
  ps: () => process.platform !== "darwin" || canRunPs("/bin/ps", ["-p", String(process.pid)]),
  "ps-list": () => canRunPs("ps", ["-axo", "pid=,args="]),
  pty: () => {
    if (process.platform !== "darwin") return true;
    const result = spawnSync("/usr/bin/python3", ["-I", "-B", "-c", "import pty; pty.openpty()"], {
      encoding: "utf8",
      timeout: 5000,
    });
    if (result.error) throw result.error;
    return !/OSError: (out of pty devices|\[Errno (1|13)\])|PermissionError: \[Errno (1|13)\]/.test(
      result.stderr,
    );
  },
};

type Requirement = keyof typeof probes;
const cache = new Map<Requirement, boolean>();

// Probe at registration, never catch errors from the test or its fixtures.
export async function needs(...requirements: Requirement[]) {
  if (inSandbox(process.env)) {
    for (const name of requirements) {
      if (!cache.has(name)) cache.set(name, await probes[name]());
      if (!cache.get(name)) return { skip: "needs " + name };
    }
  }
  return { skip: false };
}
