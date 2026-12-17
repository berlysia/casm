import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

// Run only inside the test profile. No token, path or JSON parse error leaves this process.
export const expiryReader = String.raw`
  const fs = require("node:fs");
  try {
    const token = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    if (typeof token.access_token !== "string" || !token.access_token) process.exit(1);
    const expiry = token.expiry;
    if (typeof expiry !== "string" ||
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(expiry))
      process.exit(1);
    const time = Date.parse(expiry);
    if (!Number.isFinite(time) || time <= 0) process.exit(1);
    console.log(time);
  } catch { process.exit(1); }
`;

export function agyTerminals(output: string): string[] | null {
  const peers: string[] = [];
  if (!output.trim()) return null;
  for (const line of output.trim().split("\n")) {
    const match = /^\s*(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match) return null;
    const [, pid, tty, executable] = match;
    if (!/(^|\/)agy$/.test(executable!.trim())) continue;
    const terminal = tty === "??" || tty === "?" ? "端末なし" : tty;
    peers.push(`PID ${pid} (${terminal})`);
  }
  return peers;
}

export function otherAgy(): string[] | null {
  // comm excludes command arguments, which can contain prompts.
  const uid = process.getuid?.();
  if (uid === undefined) return null;
  const ps = spawnSync("/bin/ps", ["-ww", "-U", String(uid), "-o", "pid=,tty=,comm="], {
    encoding: "utf8",
    timeout: 5000,
  });
  return ps.status === 0 ? agyTerminals(ps.stdout) : null;
}

export function peerWarning(peers: string[] | null) {
  if (!peers) return "他の agy を確認できません";
  return peers.length ? "実行中の agy " + peers.join("、") : null;
}

export async function waitForExpiry(
  initial: number | null,
  readExpiry: () => number | null,
  peers = otherAgy,
  now = Date.now,
  pause: (ms: number) => Promise<void> = sleep,
  report: (line: string) => void = console.log,
) {
  if (initial === null) return "期限を取得できません";
  let last = -1;
  for (;;) {
    const warning = peerWarning(peers());
    if (warning) return warning;
    const remaining = initial - now();
    if (remaining <= 0) break;
    const minutes = Math.ceil(remaining / 60000);
    if (minutes !== last) {
      report(`期限 ${new Date(initial).toLocaleString("ja-JP")}（あと${minutes}分）。Ctrl+C で中断できます。`);
      last = minutes;
    }
    await pause(Math.min(remaining, 10000));
  }
  if (readExpiry() !== initial) return "検査中に認証の期限が変わったか、確認できなくなりました";
  return null;
}
