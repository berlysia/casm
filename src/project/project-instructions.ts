// casm project: instructions shared across projects and set per project, read again on every turn.
// The common list lives in ~/.config/casm/project-instructions.txt (one source per line; dotfiles
// deploys it), the project's own list in project.json `instructions`. A source is an https URL or
// an absolute path. The supervisor reads them before each launch, so a turn always gets the
// current text; when a source cannot be read, the last copy that was read is used and the turn is
// told so. The text is joined after the role appendix (instructions.ts).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { atomicWrite, failure, isMissing, rethrow } from "../state.ts";
import { projectPath, readConfig } from "./store.ts";

export const MAX_PROJECT_INSTRUCTIONS = 16384;
const FETCH_TIMEOUT_MS = 5000;
const CACHE = "instructions-cache.json";
const SEEN = "instructions-seen.json";

export type Fetcher = (url: string) => Promise<string>;
export type ProjectInstructions = { text: string; hash: string };

function configHome(env: NodeJS.ProcessEnv): string {
  return env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config");
}

export function checkSource(source: string): string {
  if (source.startsWith("https://")) {
    try {
      new URL(source);
      return source;
    } catch {
      // fall through to the error below
    }
  }
  if (isAbsolute(source) && !source.includes("\0")) return source;
  throw failure(
    2,
    `Invalid instructions source: ${JSON.stringify(source)} — https の URL か絶対パスを書く。例: https://raw.githubusercontent.com/owner/repo/main/docs/instructions.md`,
  );
}

// Lines of the common list; blank lines and lines starting with # are skipped.
export function commonSources(env: NodeJS.ProcessEnv): string[] {
  const path = join(configHome(env), "casm", "project-instructions.txt");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (isMissing(error as NodeJS.ErrnoException)) return [];
    rethrow(error as Error);
  }
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map(checkSource);
}

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}
async function readSource(source: string, fetcher: Fetcher): Promise<string> {
  return source.startsWith("https://") ? fetcher(source) : readFileSync(source, "utf8");
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

// null when neither list names a source. Never throws for a source that cannot be read.
export async function loadProjectInstructions(
  dir: string,
  name: string,
  env: NodeJS.ProcessEnv,
  fetcher: Fetcher = fetchText,
): Promise<ProjectInstructions | null> {
  const sources = [...commonSources(env), ...(readConfig(dir, name).instructions ?? [])];
  if (sources.length === 0) return null;
  const path = projectPath(dir, name);
  const cache = readJson<Record<string, string>>(join(path, CACHE)) ?? {};
  const next: Record<string, string> = {};
  const parts: string[] = [];
  const stale: string[] = [];
  for (const source of sources) {
    let text: string | undefined;
    try {
      text = await readSource(source, fetcher);
      next[source] = text;
    } catch {
      text = cache[source];
      if (text !== undefined) next[source] = text;
      stale.push(source);
    }
    if (text !== undefined)
      parts.push(`<document source="${source}">\n${text.trim()}\n</document>`);
  }
  atomicWrite(join(path, CACHE), `${JSON.stringify(next)}\n`);
  const lines = [
    "[casm project] プロジェクトの指示。人が設定した読み元の最新の全文であり、上の役割の文と同じく従う（役割の文が禁じる操作は、ここにあっても行わない）。",
  ];
  if (stale.length > 0)
    lines.push(
      `- 次の読み元は今回読めなかった。${parts.length > 0 ? "前回の写しがあればそれを使っている。" : ""}${stale.join(", ")}`,
    );
  let body = parts.join("\n\n");
  if (Buffer.byteLength(body) > MAX_PROJECT_INSTRUCTIONS) {
    lines.push(
      `- 全文が ${MAX_PROJECT_INSTRUCTIONS} バイトを超えたため載せていない。人に読み元を短くするよう伝える。`,
    );
    body = "";
  }
  const text = [lines.join("\n"), body].filter((part) => part !== "").join("\n\n");
  return { text, hash: createHash("sha256").update(text).digest("hex").slice(0, 16) };
}

// For agents that take the role text on the first turn only (agy, opencode): whether this casm
// session has not yet received this version. Records the version as received.
export function takeUnseen(dir: string, name: string, casmId: string, hash: string): boolean {
  const path = join(projectPath(dir, name), SEEN);
  const seen = readJson<Record<string, string>>(path) ?? {};
  if (seen[casmId] === hash) return false;
  seen[casmId] = hash;
  atomicWrite(path, `${JSON.stringify(seen)}\n`);
  return true;
}
