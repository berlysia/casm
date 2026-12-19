// What a person sees while a command runs. Commands that can wait (on an agent, another device, a
// person or a signal) say on stderr what they are doing when they start and when its state changes,
// so a silent terminal never means "maybe dead". stdout stays the machine output (JSON and friends).

// "announces": the command can run or wait longer than about a second, so it writes a line to stderr
// before it starts waiting and on each change of state. "instant": it reads or writes local state and
// returns at once. Every command in `casm --help` has an entry; test/progress.test.ts checks it.
export type Liveness = "instant" | "announces";

export const LIVENESS: Record<string, Liveness> = {
  // worker / session
  spawn: "announces",
  resume: "announces",
  status: "announces", // --device waits for the remote serve
  open: "announces",
  ls: "announces", // --device waits for the remote serve
  wait: "announces",
  cancel: "announces",
  send: "announces",
  prune: "instant",
  peers: "announces",
  serve: "announces",
  whoami: "instant",
  // project
  project: "instant", // The help index groups hyphenated subcommands (read-paths) under project.
  "project init": "instant",
  "project list": "instant",
  "project archive": "instant",
  "project unarchive": "instant",
  "project delete": "instant",
  "project propose": "instant",
  "project policy": "instant",
  "project captures": "instant",
  "project verify": "instant",
  "project instructions": "instant",
  "project ci": "instant",
  "thread new": "instant",
  "thread send": "instant",
  "thread reroute": "instant",
  "thread withdraw": "instant",
  "thread list": "instant",
  "thread read": "instant",
  "thread hold": "instant",
  "thread untaint": "instant",
  "thread target": "instant",
  "thread close": "instant",
  say: "instant",
  answer: "instant",
  "feedback list": "instant",
  "feedback show": "instant",
  "feedback set": "instant",
  inbox: "instant",
  watch: "announces", // its screen is the announcement
  follow: "announces",
  web: "announces",
  "web status": "instant",
  "web restart": "announces",
  "web open": "instant",
  "web enroll": "instant",
  "web passkeys": "instant",
  "web revoke": "instant",
  "hub run": "announces",
  "hub status": "instant",
  "hub restart": "announces",
  upgrade: "announces", // pull, install, build and restart: one line per step
  "coordinator renew": "instant", // starts the new session in the background
  "coordinator set": "instant", // the hub starts the new session at its next wake
  "memory read": "instant",
  "memory write": "instant",
  "memory delete": "instant",
  "files list": "instant",
  "files add": "instant",
};

// One line on stderr: `casm <command>: <text>`.
export function progress(command: string, text: string): void {
  process.stderr.write(`casm ${command}: ${text}\n`);
}

// For resident commands (hub, serve): the same line with the local time, so a person scrolling back
// can tell when each change happened.
export function stamped(command: string, text: string, now = new Date()): void {
  progress(command, `[${now.toTimeString().slice(0, 8)}] ${text}`);
}

// How long a wait may last, in words: "（最大 60 秒）" or "（時間制限なし）".
export function upTo(seconds: number): string {
  return Number.isFinite(seconds) ? `（最大 ${seconds} 秒）` : "（時間制限なし）";
}
