import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Agent } from "./handle.ts";
import {
  atomicWrite,
  ensurePrivateSubdir,
  ensureState,
  failure,
  handleKey,
  isMissing,
  privateRead,
  recordPath,
  rethrow,
} from "./state.ts";

export type OpenHost =
  | { type: "claude-bg"; bgId: string }
  | { type: "codex-daemon"; socket: string }
  | {
      type: "agy-host";
      pid: number;
      processStart: string | null;
      controlSocket: string;
      logFile: string;
    };
export type OpenRecord = {
  schemaVersion: number;
  kind: "open";
  casmId: string;
  agent: Agent;
  nativeId: string | null;
  aliases: string[];
  cwd: string;
  host: OpenHost;
  createdAt: number;
  promptSha256: string;
  promptFirstLine: string;
  origin: { device: string; from: string } | null;
};
export type OpenStatus = "live" | "gone" | "unknown";
// Same shape as send.ts's SendResult, defined here so open.ts never imports send.ts.
export type OpenSendResult = {
  output: { route: "live"; state: "accepted" | "unknown"; messageId: string };
  exitCode: number;
  reason: string | null;
};
export type OpenOutput = {
  schemaVersion: number;
  kind: "open";
  casmId: string;
  handle: string | null;
  displayName: string;
  agent: Agent;
  nativeId: string | null;
  cwd: string;
  host: OpenHost;
  createdAt: number;
  status: OpenStatus;
};

// Without `create`, reading never creates open/ so a plain `ls` leaves the state untouched.
function openDirectory(state: string, create: boolean): string | null {
  const root = ensureState(state);
  if (create) {
    // Concurrent first opens race on mkdir; losing the race is fine.
    try {
      mkdirSync(join(root, "open"), { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") rethrow(error as Error);
    }
  } else {
    try {
      lstatSync(join(root, "open"));
    } catch (error) {
      if (isMissing(error as NodeJS.ErrnoException)) return null;
      rethrow(error as Error);
    }
  }
  return ensurePrivateSubdir(state, "open");
}
function readPrivateJson(path: string): unknown {
  try {
    return JSON.parse(privateRead(path));
  } catch (error) {
    if (isMissing(error as NodeJS.ErrnoException)) throw error;
    if ((error as NodeJS.ErrnoException).code === "ELOOP")
      throw failure(3, `Unsafe state file (symlink): ${path}`);
    if (error instanceof SyntaxError) throw failure(3, `Corrupt open record: ${path}`);
    throw error;
  }
}
function readOpenFile(directory: string, id: string): OpenRecord {
  const record = readPrivateJson(recordPath(directory, id)) as Partial<OpenRecord>;
  if (
    record.kind !== "open" ||
    record.casmId !== id ||
    typeof record.schemaVersion !== "number" ||
    !Number.isInteger(record.schemaVersion) ||
    record.schemaVersion < 1
  )
    throw failure(3, `Invalid open record: ${id}`);
  return record as OpenRecord;
}
export function saveOpenRecord(state: string, record: OpenRecord, withIndex: boolean): void {
  const directory = openDirectory(state, true)!;
  atomicWrite(recordPath(directory, record.casmId), `${JSON.stringify(record)}\n`);
  // The index goes last so a handle never points at a half-written session.
  if (withIndex)
    for (const alias of record.aliases)
      atomicWrite(
        join(directory, `index-${handleKey(alias)}.json`),
        JSON.stringify({ casmId: record.casmId }),
      );
}
export function findOpenRecord(state: string, handle: string): OpenRecord | null {
  const key = handleKey(handle);
  const directory = openDirectory(state, false);
  if (directory === null) return null;
  try {
    const index = readPrivateJson(join(directory, `index-${key}.json`)) as { casmId?: string };
    if (typeof index.casmId !== "string") throw failure(3, `Invalid open index: ${handle}`);
    return readOpenFile(directory, index.casmId);
  } catch (error) {
    if (isMissing(error as NodeJS.ErrnoException)) return null;
    throw error;
  }
}
export function listOpenRecords(state: string): OpenRecord[] {
  const directory = openDirectory(state, false);
  if (directory === null) return [];
  return readdirSync(directory)
    .filter((name) => /^[0-9a-f-]{36}\.json$/i.test(name))
    .map((name) => readOpenFile(directory, name.slice(0, -5)));
}
export function openHandle(record: OpenRecord): string | null {
  return record.nativeId === null ? null : (record.aliases[0] ?? null);
}
export function openDisplayName(record: OpenRecord): string {
  const handle = openHandle(record);
  if (handle !== null) return handle;
  const host = record.host as { type?: string; bgId?: unknown };
  if (host.type === "claude-bg" && typeof host.bgId === "string" && /^[0-9a-f]{8}$/.test(host.bgId))
    return `claude-bg:${host.bgId}`;
  return `open:${record.casmId}`;
}
export function openOutput(record: OpenRecord, status: OpenStatus): OpenOutput {
  return {
    schemaVersion: record.schemaVersion,
    kind: "open",
    casmId: record.casmId,
    handle: openHandle(record),
    displayName: openDisplayName(record),
    agent: record.agent,
    nativeId: record.nativeId,
    cwd: record.cwd,
    host: record.host,
    createdAt: record.createdAt,
    status,
  };
}
