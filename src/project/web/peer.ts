// Who owns the other end of a loopback TCP connection, from /proc/net/tcp{,6} (Linux).
// casm web only talks to tailscaled, which runs as root: a process of the user's own uid (an agent
// session, a worker with network access) could otherwise reach 127.0.0.1 and forge the
// Tailscale-User-Login header that Tailscale Serve otherwise sets.
import { readFileSync } from "node:fs";

export type ProcReader = (path: string) => string;
const readProc: ProcReader = (path) => readFileSync(path, "utf8");

// The uid of the socket whose local port is remotePort and whose remote port is localPort, or null.
export function peerUid(
  remotePort: number,
  localPort: number,
  read: ProcReader = readProc,
): number | null {
  for (const path of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text: string;
    try {
      text = read(path);
    } catch {
      continue;
    }
    for (const line of text.split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields.length < 8) continue;
      const local = portOf(fields[1]!);
      const remote = portOf(fields[2]!);
      if (local === remotePort && remote === localPort) return Number(fields[7]);
    }
  }
  return null;
}
function portOf(address: string): number {
  const hex = address.split(":").at(-1) ?? "";
  return /^[0-9A-Fa-f]{4}$/.test(hex) ? Number.parseInt(hex, 16) : -1;
}

// macOS has no /proc. lsof run as the user sees the user's own processes; tailscaled (root) or
// the Tailscale network extension may not be visible. So on macOS the window refuses a
// connection whose other end it finds in a process of the user's own uid (an agent or a worker),
// and lets in one whose other end belongs to another user or is not visible.
export type Runner = (file: string, args: string[]) => Promise<{ status: number; stdout: string }>;
export type PeerOwner = "self" | "other";

export async function macPeerOwner(
  remotePort: number,
  localPort: number,
  uid: number,
  run: Runner,
): Promise<PeerOwner> {
  const { status, stdout } = await run("/usr/sbin/lsof", [
    "-nP",
    `-iTCP:${remotePort}`,
    "-sTCP:ESTABLISHED",
    "-F",
    "pun",
  ]);
  // lsof exits 1 when it lists nothing; anything else is a failure, and the caller refuses.
  if (status !== 0 && !(status === 1 && stdout.trim() === ""))
    throw new Error(`lsof exited ${status}`);
  const peer = `127.0.0.1:${remotePort}->127.0.0.1:${localPort}`;
  let owner: number | null = null;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("p")) owner = null;
    else if (line.startsWith("u")) owner = Number(line.slice(1));
    else if (line.startsWith("n") && line.slice(1) === peer && owner === uid) return "self";
  }
  return "other";
}
