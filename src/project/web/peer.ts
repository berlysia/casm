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
