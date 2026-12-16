import { depthSetting, failure } from "./state.ts";

export const accesses = ["rw", "write", "none"] as const;
export type BoardAccess = (typeof accesses)[number];
export function isAccess(value: string | undefined): value is BoardAccess {
  return value !== undefined && (accesses as readonly string[]).includes(value);
}
export function narrower(a: BoardAccess, b: BoardAccess): BoardAccess {
  return accesses.indexOf(a) >= accesses.indexOf(b) ? a : b;
}

const prefixes = ["CASM_", "PEDUM_"];
export const workerMarkers = prefixes.flatMap((prefix) =>
  ["SELF", "PARENT", "DEPTH"].map((key) => prefix + key),
);
const workerKeys = [
  "SELF",
  "PARENT",
  "DEPTH",
  "MAX_DEPTH",
  "BOARD",
  "BOARD_ACCESS",
  "ENV",
  "PROJECT_TAINTED",
  "CLOUD_JOB",
  "CLOUD_NAME",
  "CLOUD_PROMPT",
];
// Keep test switches and unknown (possibly secret) variables out of alias expansion.
const known = [
  ...workerKeys,
  "AGY_HOST_KILL_GRACE_MS",
  "AGY_HOST_READ_TIMEOUT_MS",
  "CLOUD_CLAUDE",
  "CLOUD_CREATE_MS",
  "CLOUD_FETCH_URL",
  "CLOUD_POLL_MS",
  "CLOUD_SCRIPT_STYLE",
  "CODEX_RPC_TIMEOUT_MS",
  "CODEX_STEER",
  "FOLLOW_POLL_MS",
  "HUB_GRACE_MS",
  "HUB_POLL_MS",
  "KILL_GRACE_MS",
  "LOCK_SETTLE_MS",
  "NO_SYSTEMD_SCOPE",
  "OPENCODE_SERVER",
  "OPEN_AGY_TIMEOUT_MS",
  "OPEN_POLL_MS",
  "OPEN_RESOLVE_MS",
  "OPEN_START_TIMEOUT_MS",
  "OPEN_STATUS_TIMEOUT_MS",
  "REMOTE_POLL_MS",
  "SEND_TIMEOUT_MS",
  "TORIFUNE_BIN",
  "VERIFY_BASE",
  "VERIFY_REFS",
  "WATCH_MS",
  "WORKER_STARTUP_MS",
  "WORKER_TIMEOUT_MS",
];

export function projectTainted(env: NodeJS.ProcessEnv): boolean {
  return env.CASM_PROJECT_TAINTED === "1" || env.PEDUM_PROJECT_TAINTED === "1";
}

export function boardCeiling(env: NodeJS.ProcessEnv): BoardAccess | undefined {
  let limit: BoardAccess | undefined;
  for (const prefix of prefixes) {
    const key = prefix + "BOARD_ACCESS";
    const value = env[key];
    if (!value) continue;
    if (!isAccess(value)) throw failure(2, `Invalid ${key}: ${value}`);
    limit = limit ? narrower(limit, value) : value;
  }
  return limit;
}

// Delete both inherited spellings even when the replacement is absent. In particular,
// assigning undefined to process.env would leave the literal string "undefined".
export function setPair(env: NodeJS.ProcessEnv, key: string, value?: string): void {
  for (const prefix of prefixes) {
    if (value) env[prefix + key] = value;
    else delete env[prefix + key];
  }
}

// Only CASM_ is refreshed at an old worker boundary. The identity and board
// must refer to the same generation as the worker record used for permission checks.
export function workerValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  return env["CASM_" + key] || env["PEDUM_" + key] || undefined;
}

export function normalizeEnv(env: NodeJS.ProcessEnv): void {
  const limit = boardCeiling(env);
  const depth = depthSetting(env, "DEPTH");
  const maxDepth = depthSetting(env, "MAX_DEPTH");
  for (const key of known) {
    let value = env["PEDUM_" + key] || env["CASM_" + key];
    if (workerKeys.includes(key)) value = workerValue(env, key);
    if (key === "DEPTH") value = depth?.toString();
    if (key === "MAX_DEPTH") value = maxDepth?.toString();
    if (key === "PROJECT_TAINTED" && projectTainted(env)) value = "1";
    if (key === "BOARD_ACCESS") value = limit;
    setPair(env, key, value);
  }
}

export function normalizedEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next = { ...env };
  normalizeEnv(next);
  return next;
}

export function stripWorkerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next = { ...env };
  for (const key of workerKeys) setPair(next, key);
  return next;
}

// A new worker or remote request must not inherit the caller's identity or board selection.
// Retain the limits and any inherited outside-content mark.
export function requestEnv(
  env: NodeJS.ProcessEnv,
  depth: number,
  from: string,
): NodeJS.ProcessEnv {
  const next = stripWorkerEnv(env);
  setPair(next, "MAX_DEPTH", depthSetting(env, "MAX_DEPTH")?.toString());
  setPair(next, "BOARD_ACCESS", boardCeiling(env));
  if (projectTainted(env)) setPair(next, "PROJECT_TAINTED", "1");
  setPair(next, "DEPTH", String(depth));
  setPair(next, "SELF", from === "unknown" ? undefined : from);
  return next;
}
