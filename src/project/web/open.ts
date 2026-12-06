// casm web open: the window's address for a person who already runs `casm web` (or its service).
import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { connect } from "node:net";
import { delimiter, join } from "node:path";
import type { WebConfig } from "./config.ts";
import { publicOrigin } from "./config.ts";

export function windowUrl(config: WebConfig, project: string | null): string {
  const base = `${publicOrigin(config)}/`;
  return project === null ? base : `${base}#/p/${encodeURIComponent(project)}`;
}

// Whether something accepts connections on 127.0.0.1:<port>. casm web closes a same-uid peer
// right after accepting it, which still counts as listening.
export function listening(port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (ok: boolean): void => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function onPath(command: string, env: NodeJS.ProcessEnv): boolean {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    try {
      accessSync(join(dir, command), constants.X_OK);
      return true;
    } catch {
      // next
    }
  }
  return false;
}

// The command that opens a URL in this desktop's browser, or null over ssh / without a desktop.
export function browserOpener(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | null {
  if (env.SSH_CONNECTION !== undefined || env.SSH_TTY !== undefined) return null;
  if (platform === "darwin") return "open";
  if (platform === "linux" && (env.DISPLAY || env.WAYLAND_DISPLAY) && onPath("xdg-open", env))
    return "xdg-open";
  return null;
}

export function openInBrowser(command: string, url: string): void {
  const child = spawn(command, [url], { detached: true, stdio: "ignore", shell: false });
  child.on("error", () => {});
  child.unref();
}
