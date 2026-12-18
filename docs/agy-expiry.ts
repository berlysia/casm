import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

// Run only inside the test profile. No token, path or JSON parse error leaves this process.
export const expiryReader = String.raw`
  const fs = require("node:fs");
  function inspect() {
    let raw, stored;
    try { raw = fs.readFileSync(process.argv[1], "utf8"); } catch { return 10; }
    try { stored = JSON.parse(raw); } catch { return 11; }
    if (!stored || typeof stored !== "object") return 12;
    // agy 1.5.32 codeassistclient.StoredToken wraps oauth2.Token under "token".
    const token = Object.hasOwn(stored, "token") ? stored.token : stored;
    if (typeof token?.access_token !== "string" || !token.access_token) return 12;
    const expiry = token.expiry;
    if (expiry == null) return 13;
    if (typeof expiry !== "string" ||
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(expiry))
      return 14;
    const time = Date.parse(expiry);
    if (!Number.isFinite(time) || time <= 0) return 14;
    console.log(time);
    return 0;
  }
  process.exitCode = inspect();
`;

export function expiryFailure(status: number | null): string {
  switch (status) {
    case 10:
      return "認証ファイルを読み取れません";
    case 11:
      return "認証ファイルが JSON 形式ではありません";
    case 12:
      return "認証の保存形式を識別できません";
    case 13:
      return "有効期限の記録がありません";
    case 14:
      return "有効期限の時刻を解釈できません";
    default:
      return "期限の取得処理が完了しませんでした";
  }
}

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
  let target = initial;
  let retries = 0;
  let lastWarning: string | null = null;
  function observe() {
    const warning = peerWarning(peers());
    if (warning && warning !== lastWarning)
      report(new Date(now()).toLocaleString("ja-JP") + " " + warning);
    lastWarning = warning;
    return warning;
  }

  for (;;) {
    let last = -1;
    while (now() < target) {
      observe();
      const remaining = target - now();
      if (remaining <= 0) break;
      const minutes = Math.ceil(remaining / 60000);
      if (minutes !== last) {
        report(`期限 ${new Date(target).toLocaleString("ja-JP")}（あと${minutes}分）。Ctrl+C で中断できます。`);
        last = minutes;
      }
      await pause(Math.min(remaining, 10000));
    }

    // A peer can refresh the token while we wait for it to exit. Check the
    // timestamp again once it is gone, then sample peers just before sending.
    let current = readExpiry();
    let deadline: number | undefined;
    while (current === target) {
      const warning = observe();
      if (!warning) {
        if (deadline === undefined) return null;
        current = readExpiry();
        if (current !== target) break;
        if (!observe()) return null;
      }
      if (deadline === undefined) {
        deadline = now() + 300000;
        report("期限後の送信を最大5分待ちます。");
      }
      const remaining = deadline - now();
      if (remaining <= 0) return "5分待っても他の agy の終了を確認できません（" + lastWarning + "）";
      await pause(Math.min(remaining, 2000));
    }
    if (current === null) return "期限を取得できません";
    const date = new Date(current).toLocaleString("ja-JP");
    if (retries === 2) return "待ち直し2回の上限に達しました。新しい期限 " + date;
    target = current;
    report(`新しい期限 ${date}（待ち直し ${++retries}/2）`);
  }
}
