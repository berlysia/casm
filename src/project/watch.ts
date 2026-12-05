// casm watch: the inbox kept on screen, redrawn when the ledger changes, with a prompt line where
// the person answers cards. Answers go through answer(), so the person check (a terminal and no
// agent marks) still applies: run from an agent, the line is refused with exit 13's message.
import { statSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { answer } from "./human.ts";
import type { Tty } from "./human.ts";
import { inboxText } from "./render.ts";
import { projectPath, readConfig, readEvents } from "./store.ts";
import { allThreads } from "./thread.ts";

const CLEAR = "\u001b[2J\u001b[H";
const HELP = "カードに答える: <カード> <番号>（例: c-12 1）  終了: q";

export function screen(dir: string, project: string, note: string): string {
  const text = inboxText(
    project,
    allThreads(dir, project),
    readEvents(dir, project),
    readConfig(dir, project),
  );
  return `${CLEAR}${text}\n${note === "" ? "" : `${note}\n`}${HELP}\n`;
}

// What a typed line does: null to quit, otherwise the note shown under the inbox.
export function handleLine(
  dir: string,
  project: string,
  line: string,
  env: NodeJS.ProcessEnv,
  tty: Tty,
): string | null {
  const words = line.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "";
  if (words[0] === "q" || words[0] === "quit") return null;
  if (words.length !== 2) return `分からない入力: ${line.trim()}`;
  try {
    const result = answer(dir, project, words[0]!, words[1]!, env, tty);
    return `${result.card} に ${result.option}（${result.label}）と答えた`;
  } catch (error) {
    return `答えられなかった: ${(error as Error).message}`;
  }
}

function stamp(dir: string, project: string): string {
  const stat = statSync(join(projectPath(dir, project), "events.jsonl"));
  return `${stat.size}:${stat.mtimeMs}`;
}

export async function watch(
  dir: string,
  project: string,
  env: NodeJS.ProcessEnv,
  tty: Tty,
  intervalMs: number,
): Promise<number> {
  readConfig(dir, project);
  if (process.stdout.isTTY !== true || process.stdin.isTTY !== true) {
    process.stdout.write(screen(dir, project, "").slice(CLEAR.length));
    return 0;
  }
  let note = "";
  let last = "";
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "> " });
  const draw = (): void => {
    last = stamp(dir, project);
    process.stdout.write(screen(dir, project, note));
    rl.prompt(true);
  };
  draw();
  // Threads also change through casm records (a worker finishing), so redraw on a slow beat too.
  let beats = 0;
  const timer = setInterval(() => {
    beats += 1;
    if (stamp(dir, project) !== last || beats % 10 === 0) draw();
  }, intervalMs);
  return await new Promise<number>((resolve) => {
    rl.on("line", (line) => {
      const next = handleLine(dir, project, line, env, tty);
      if (next === null) rl.close();
      else {
        note = next;
        draw();
      }
    });
    rl.on("close", () => {
      clearInterval(timer);
      resolve(0);
    });
  });
}
