// casm watch: the inbox kept on screen, redrawn when the ledger changes, with a prompt line where
// the person answers cards. Answers go through answer(), so the person check (a terminal and no
// agent marks) still applies: run from an agent, the line is refused with exit 13's message.
import { projectDiagnostics } from "./diagnostics.ts";
import { markProjectDeliveries } from "./auto-delivery.ts";
import { statSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isMissing, privateRead, lockOwnerAlive } from "../state.ts";
import { sanitize } from "./protocol.ts";
import { answer, say } from "./human.ts";
import type { Tty } from "./human.ts";
import { inboxText } from "./render.ts";
import { projectPath, readConfig, readEvents } from "./store.ts";
import { allThreads } from "./thread.ts";

const CLEAR = "\u001b[2J\u001b[H";
const HELP =
  "回答: <カード> <番号> [文]（文だけなら c-12 - 文）  調整役へ発言: say <発言>  更新: r  ヘルプ: ?  終了: q";
const COMMANDS = [
  "回答: <カード> <番号>（例: c-12 1）",
  "文を添える: <カード> <番号> <文>（例: c-12 2 テストは後回しでよい）",
  "文だけで答える: <カード> - <文>（例: c-12 - まず原因を調べてほしい）",
  "調整役へ発言: say <発言>（例: say README を確認して）",
  "更新: r / reload  ヘルプ: ? / help  終了: q / quit",
].join("\n");

export function isHubRunning(dir: string): boolean {
  try {
    const owner: unknown = JSON.parse(privateRead(join(dir, "locks", "casm-hub")));
    return (
      typeof owner === "object" &&
      owner !== null &&
      "pid" in owner &&
      typeof owner.pid === "number" &&
      Number.isSafeInteger(owner.pid) &&
      owner.pid > 0 &&
      "start" in owner &&
      typeof owner.start === "string" &&
      lockOwnerAlive(owner.pid, owner.start)
    );
  } catch (error) {
    // The lock can disappear or still be empty while the hub starts.
    if (error instanceof SyntaxError || isMissing(error as NodeJS.ErrnoException)) return false;
    throw error;
  }
}

export function screen(dir: string, project: string, note: string): string {
  const events = readEvents(dir, project);
  const config = readConfig(dir, project);
  const list = markProjectDeliveries(
    dir,
    project,
    events,
    allThreads(dir, project, events),
    config,
  );
  const text = inboxText(project, list, events, config, {
    hubRunning: isHubRunning(dir),
    diagnostics: projectDiagnostics(dir, project, events, list),
  });
  return `${CLEAR}${text}\n${note === "" ? "" : `${sanitize(note, true)}\n`}${HELP}\n`;
}

// What a typed line does: null to quit, otherwise the note shown under the inbox.
export function handleLine(
  dir: string,
  project: string,
  line: string,
  env: NodeJS.ProcessEnv,
  tty: Tty,
): string | null {
  const input = line.trim();
  if (input === "") return "";
  const words = input.split(/\s+/);
  if (words[0] === "q" || words[0] === "quit") return null;
  if (input === "r" || input === "reload") return "更新しました";
  if (input === "?" || input === "help") return COMMANDS;
  if (words[0] === "say" && words.length > 1) {
    try {
      say(dir, project, input.slice(3).trimStart(), env, tty, false);
      return "調整役への発言を受け付けました";
    } catch (error) {
      return `発言できなかった: ${(error as Error).message}`;
    }
  }
  if (words.length < 2 || !words[0]!.startsWith("c-")) return `分からない入力: ${line.trim()}`;
  // Whatever follows the card and the number is the person's own words, spaces and all.
  const rest = input.slice(words[0]!.length).trimStart().slice(words[1]!.length).trim();
  const choice = words[1] === "-" ? null : words[1]!;
  if (choice === null && rest === "") return "文だけで答えるときは c-12 - <文> の形で書く";
  try {
    const result = answer(dir, project, words[0]!, choice, env, tty, rest === "" ? null : rest);
    if (result.option === null) return `${result.card} に文で答えた`;
    return `${result.card} に ${result.option}（${result.label}）${result.text ? "に文を添えて" : "と"}答えた`;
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
