import { renameSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
export function steerDir(dir: string): string {
  return join(dir, "steer");
}
const SAFE_ID = /^[A-Za-z0-9._-]+$/;
export function steerInbox(dir: string, casmId: string): string {
  if (!SAFE_ID.test(casmId)) throw new Error("unexpected casm id: " + casmId);
  return join(steerDir(dir), `${casmId}.json`);
}
export const CLAIMED = /^(?<casmId>[A-Za-z0-9._-]+)\.json\.[A-Za-z0-9-]+\.claimed$/;

export type Inbox = {
  claim?: number;
  project: string;
  thread: string;
  casmId: string;
  turn: number;
  seqs: number[];
  tainted?: boolean;
  text: string;
};

export function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}
export function names(dir: string): string[] {
  try {
    return readdirSync(steerDir(dir));
  } catch {
    return [];
  }
}

// Inboxes published before queue.claimed existed can still be taken by a running hook.
// Scan live files before claimed files so an atomic rename cannot slip between the reads.
export function legacyReservations(dir: string, project: string): number[] {
  const reserved: number[] = [];
  function inspect(name: string) {
    const inbox = readJson<Inbox>(join(steerDir(dir), name));
    if (inbox?.project === project && inbox.claim === undefined) reserved.push(...inbox.seqs);
  }
  for (const name of names(dir)) if (name.endsWith(".json")) inspect(name);
  for (const name of names(dir)) if (CLAIMED.test(name)) inspect(name);
  return reserved;
}

// Takes back an unclaimed inbox. False when a hook claimed it first (collect it, then retry).
export function retract(path: string): boolean {
  const taken = `${path}.retract`;
  try {
    renameSync(path, taken);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  rmSync(taken, { force: true });
  return true;
}
