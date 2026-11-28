#!/usr/bin/env node
// casm: let coding agent CLIs orchestrate each other and message each other's sessions.

const USAGE = `usage: casm <command> [options]

commands:
  spawn <agent> [--write] [--cwd <dir>] [--model <m>] [--timeout <s>] [--background] -- <prompt|->
  resume <handle> [--timeout <s>] -- <prompt|->
  status <handle>
  ls [--json]
  wait <handle> [--timeout <s>]
  send <target> [--from <handle>] [--via live|mailbox] -- <message|->
  whoami

agents: claude codex agy opencode grok`;

type Command = (args: string[]) => Promise<number>;

const commands: Record<string, Command> = {};

export function registerCommand(name: string, run: Command): void {
  commands[name] = run;
}

export async function main(argv: string[]): Promise<number> {
  const [name, ...rest] = argv;
  if (name === undefined || name === "-h" || name === "--help") {
    process.stdout.write(`${USAGE}\n`);
    return name === undefined ? 2 : 0;
  }
  const run = commands[name];
  if (run === undefined) {
    process.stderr.write(`casm: unknown command: ${name}\n${USAGE}\n`);
    return 2;
  }
  return run(rest);
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
