#!/usr/bin/env node
// casm: let coding agent CLIs orchestrate each other and message each other's sessions.
import { readFileSync } from "node:fs";
import { getAdapter } from "./adapters/index.ts";
import { isAccess } from "./board.ts";
import { prune } from "./worktree.ts";
import type { WorkerMode } from "./worktree.ts";
import type { Agent } from "./handle.ts";
import { worker } from "./proc.ts";
import { cancel, resume, sessions, sessionOutput, start, status, wait, waitMany } from "./run.ts";
import { ensureState, errorMessage, failure } from "./state.ts";
import { send } from "./send.ts";

const USAGE = `usage: casm <command> [options]

commands:
  spawn <agent> [--read-only|--in-place] [--board rw|write|none] [--cwd <dir>] [--model <m>] [--effort <e>] [--timeout <s>] [--background] -- <prompt|->
  resume <handle> [--timeout <s>] -- <prompt|->
  status <handle>
  ls [--json]
  wait <handle>... [--any] [--timeout <s>]
  cancel <handle>
  send <target> [--from <handle>] [--via live|mailbox] -- <message|->
  prune [--days <n>]
  whoami

By default a worker writes in a git worktree and branch of its own (casm/<id>), made from HEAD of
the repository at --cwd; casm commits each turn there. --read-only reads --cwd as is (shareable by
many workers); --in-place writes in --cwd itself, which must be a worktree root (--write is the old
name). prune removes worktrees of workers finished more than --days (default 7) ago; branches stay.

agents: claude codex agy opencode grok`;

type Command = (args: string[]) => Promise<number>;

const commands: Record<string, Command> = {};

export function registerCommand(name: string, run: Command): void {
  commands[name] = run;
}

type Arguments = {
  positionals: string[];
  values: Record<string, string>;
  flags: Set<string>;
  text: string | null;
};
function argumentsFor(
  args: string[],
  values: string[],
  flags: string[],
  needsText = false,
): Arguments {
  const result: Arguments = { positionals: [], values: {}, flags: new Set(), text: null };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--") {
      const rest = args.slice(index + 1);
      if (!needsText || rest.length !== 1) throw failure(2, "Expected one prompt/message after --");
      result.text = rest[0] === "-" ? readFileSync(0, "utf8") : rest[0]!;
      break;
    }
    if (flags.includes(arg)) result.flags.add(arg);
    else if (values.includes(arg)) {
      const value = args[++index];
      if (value === undefined || value.startsWith("--"))
        throw failure(2, `Missing value for ${arg}`);
      result.values[arg] = value;
    } else if (arg.startsWith("-")) throw failure(2, `Unknown option: ${arg}`);
    else result.positionals.push(arg);
  }
  if (needsText && result.text === null) throw failure(2, "Expected -- <prompt|->");
  return result;
}
function seconds(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0)
    throw failure(2, "--timeout must be positive seconds");
  return number;
}
function one(args: Arguments): string {
  if (args.positionals.length !== 1) throw failure(2, "Expected exactly one agent or handle");
  return args.positionals[0]!;
}
function json(value: object): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}
registerCommand("spawn", async (args) => {
  const parsed = argumentsFor(
    args,
    ["--cwd", "--model", "--effort", "--timeout", "--board"],
    ["--write", "--in-place", "--read-only", "--background"],
    true,
  );
  const agent = one(parsed);
  const picked = ["--read-only", "--in-place", "--write"].filter((flag) => parsed.flags.has(flag));
  if (picked.length > 1) throw failure(2, `Choose one of: ${picked.join(", ")}`);
  const mode: WorkerMode = parsed.flags.has("--read-only")
    ? "read-only"
    : picked.length === 1
      ? "in-place"
      : "worktree";
  getAdapter(agent);
  const board = parsed.values["--board"];
  if (board !== undefined && !isAccess(board))
    throw failure(2, "--board must be rw, write or none");
  const record = await start({
    agent: agent as Agent,
    prompt: parsed.text!,
    mode,
    cwd: parsed.values["--cwd"] ?? process.cwd(),
    ...(parsed.values["--model"] === undefined ? {} : { model: parsed.values["--model"] }),
    ...(parsed.values["--effort"] === undefined ? {} : { effort: parsed.values["--effort"] }),
    timeout: seconds(parsed.values["--timeout"], 1800),
    background: parsed.flags.has("--background"),
    ...(board === undefined ? {} : { board }),
  });
  json(sessionOutput(record));
  return record.status === "failed" ? 1 : 0;
});
registerCommand("resume", async (args) => {
  const parsed = argumentsFor(args, ["--timeout"], [], true);
  const record = await resume(one(parsed), parsed.text!, seconds(parsed.values["--timeout"], 1800));
  json(sessionOutput(record));
  return record.status === "done" ? 0 : 1;
});
registerCommand("status", async (args) => {
  json(sessionOutput(status(one(argumentsFor(args, [], [])))));
  return 0;
});
registerCommand("ls", async (args) => {
  const parsed = argumentsFor(args, [], ["--json"]);
  if (parsed.positionals.length !== 0) throw failure(2, "ls takes no positional arguments");
  const records = sessions().map(sessionOutput);
  if (parsed.flags.has("--json")) json(records);
  else for (const record of records) process.stdout.write(`${record.handle}\t${record.status}\n`);
  return 0;
});
registerCommand("wait", async (args) => {
  const parsed = argumentsFor(args, ["--timeout"], ["--any"]);
  if (parsed.positionals.length === 0) throw failure(2, "Expected at least one handle");
  const timeout = seconds(parsed.values["--timeout"], Infinity);
  if (parsed.positionals.length === 1) {
    const result = await wait(parsed.positionals[0]!, timeout);
    json(sessionOutput(result.record));
    return result.exitCode;
  }
  const result = await waitMany(parsed.positionals, {
    any: parsed.flags.has("--any"),
    timeout,
  });
  json(result.records.map(sessionOutput));
  return result.exitCode;
});
registerCommand("cancel", async (args) => {
  const record = await cancel(one(argumentsFor(args, [], [])));
  json(sessionOutput(record));
  return 0;
});
registerCommand("send", async (args) => {
  const parsed = argumentsFor(args, ["--from", "--via"], [], true);
  const via = parsed.values["--via"];
  if (via !== undefined && via !== "live" && via !== "mailbox")
    throw failure(2, "--via must be live or mailbox");
  const result = await send({
    target: one(parsed),
    message: parsed.text!,
    ...(via === undefined ? {} : { via }),
    ...(parsed.values["--from"] === undefined ? {} : { from: parsed.values["--from"] }),
  });
  json(result.output);
  if (result.reason !== null) process.stderr.write(`casm: ${result.reason}\n`);
  return result.exitCode;
});
registerCommand("prune", async (args) => {
  const parsed = argumentsFor(args, ["--days"], []);
  if (parsed.positionals.length !== 0) throw failure(2, "prune takes no positional arguments");
  const raw = parsed.values["--days"] ?? "7";
  const days = Number(raw);
  if (!Number.isFinite(days) || days < 0) throw failure(2, "--days must be a number >= 0");
  const dir = ensureState();
  const pruned = prune(dir, sessions(dir), days, process.env);
  json(pruned);
  return pruned.some((entry) => entry.error !== null) ? 1 : 0;
});
registerCommand("whoami", async (args) => {
  if (args.length !== 0) throw failure(2, "whoami takes no arguments");
  if (process.env.CASM_SELF === undefined) throw failure(9, "CASM_SELF is not set");
  process.stdout.write(`${process.env.CASM_SELF}\n`);
  return 0;
});

export async function main(argv: string[]): Promise<number> {
  const [name, ...rest] = argv;
  if (name === undefined || name === "-h" || name === "--help") {
    process.stdout.write(`${USAGE}\n`);
    return name === undefined ? 2 : 0;
  }
  const run = Object.hasOwn(commands, name) ? commands[name] : undefined;
  if (run === undefined) {
    process.stderr.write(`casm: unknown command: ${name}\n${USAGE}\n`);
    return 2;
  }
  try {
    return await run(rest);
  } catch (error) {
    const code =
      error instanceof Error && "exitCode" in error && typeof error.exitCode === "number"
        ? error.exitCode
        : 1;
    process.stderr.write(
      `casm: ${errorMessage(error as Error)}\n${code === 2 ? `${USAGE}\n` : ""}`,
    );
    return code;
  }
}

if (import.meta.main) {
  if (process.argv[2] === "_worker" && process.send !== undefined) {
    process.once("message", async () => {
      try {
        await worker(process.argv[3]!, process.argv[4]!);
      } catch (error) {
        process.send?.({ error: errorMessage(error as Error), exitCode: 1 });
        process.stderr.write(`casm worker: ${errorMessage(error as Error)}\n`);
        process.exitCode = 1;
        process.disconnect?.();
      }
    });
  } else process.exitCode = await main(process.argv.slice(2));
}
