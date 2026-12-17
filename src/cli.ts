#!/usr/bin/env node
// casm: let coding agent CLIs orchestrate each other and message each other's sessions.
import { normalizeEnv } from "./env.ts";
import { readFileSync } from "node:fs";
import { getAdapter } from "./adapters/index.ts";
import { isAccess } from "./board.ts";
import { sender, whoami } from "./envelope.ts";
import { parseHandle } from "./handle.ts";
import {
  assertOpenDepth,
  listOpen,
  lookupOpen,
  openSession,
  openOutputFor,
  refuseOpenHandle,
} from "./open.ts";
import type { Agent } from "./handle.ts";
import { runAgyHost } from "./open-agy-host.ts";
import { peers } from "./peers.ts";
import { progress, stamped, upTo } from "./progress.ts";
import { worker } from "./proc.ts";
import { buildRequestId, remoteRpc } from "./remote.ts";
import { cancel, resume, sessions, sessionOutput, start, status, wait, waitMany } from "./run.ts";
import type { SessionOutput } from "./run.ts";
import type { SessionRecord } from "./state.ts";
import type { OpenOutput } from "./open-state.ts";
import { send } from "./send.ts";
import { runServe } from "./serve.ts";
import { CLOUD_AGENT, cloudTurn } from "./cloud.ts";
import { runVerify } from "./project/verify.ts";
import {
  stateDirectory,
  configDirectory,
  SCHEMA_VERSION,
  currentDepth,
  ensureState,
  errorMessage,
  failure,
} from "./state.ts";
import { prune } from "./worktree.ts";
import { PROJECT_USAGE, projectCommands } from "./project/cli.ts";
import type { WorkerMode } from "./worktree.ts";

const WORKER_USAGE = `  spawn <agent> [--read-only|--in-place] [--board rw|write|none] [--cwd <dir>] [--model <m>] [--effort <e>] [--timeout <s>] [--background] [--device <id>] [--reply-timeout <s>] [--request-id <id>] -- <prompt|->
  resume <handle> [--timeout <s>] [--background] [--reply-timeout <s>] [--request-id <id>] -- <prompt|->
  resume <claude-cloud handle> --collect [--timeout <s>] [--background]
  status <handle> [--reply-timeout <s>]
  open <claude|codex|agy> [--cwd <dir>] [--model <m>] [--device <id>] [--reply-timeout <s>] [--request-id <id>] -- <prompt|->
  ls [--json] [--device <id>]
  wait <handle>... [--any] [--timeout <s>] [--reply-timeout <s>]
  cancel <handle>
  send <target> [--from <handle>] [--via live|mailbox] [--wait <s>] [--reply-timeout <s>] [--request-id <id>] -- <message|->
  prune [--days <n>]
  peers [--json]
  serve [--poll-ms <ms>]
  whoami`;

const USAGE = `usage: casm <command> [options]
       casm <command> --help    コマンドごとの使い方

worker / session 操作（エージェント CLI を起動し、やりとりする）:
${WORKER_USAGE}

project（調整役とスレッドで作業を進める）:
  はじめ方:
    1. casm project init <name> --cwd <repo>   プロジェクトを作る
    2. casm hub run --project <name>           調整役とスレッドを動かす（別の端末で起動したまま）
    3. casm say <name> -- "依頼内容"            調整役に頼む
    4. casm watch <name>                       受信箱を見て質問カードに答える
  説明と例: casm project --help
${PROJECT_USAGE}

By default a worker writes in a git worktree and branch of its own (casm/<id>), made from HEAD of
the repository at --cwd; casm commits each turn there. --read-only reads --cwd as is (shareable by
many workers); --in-place writes in --cwd itself, which must be a worktree root (--write is the old
name). prune removes worktrees of workers finished more than --days (default 7) ago; branches stay.

claude-cloud runs a Claude Code cloud session (claude --cloud, started under script(1)); a turn
ends when the session pushes .casm/<id>/turn-<k>.json to a claude/* branch. Timeout and cancel stop
only casm's wait; resume --collect waits again for the last turn's file.

agents: claude codex agy opencode grok claude-cloud`;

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
      if (!needsText) throw failure(2, "This command takes no text after --");
      if (rest.length !== 1)
        throw failure(
          2,
          `Expected one prompt/message after -- (got ${rest.length}): quote it as one argument, e.g. -- "fix the README", or pass - to read stdin`,
        );
      result.text = rest[0] === "-" ? readFileSync(0, "utf8") : rest[0]!;
      break;
    }
    if (flags.includes(arg)) result.flags.add(arg);
    else if (values.includes(arg)) {
      const value = args[++index];
      if (value === undefined || value.startsWith("--"))
        throw failure(2, `Missing value for ${arg}: write ${arg} <value>`);
      result.values[arg] = value;
    } else if (arg.startsWith("-")) throw failure(2, `Unknown option: ${arg}`);
    else result.positionals.push(arg);
  }
  if (needsText && result.text === null)
    throw failure(
      2,
      `Expected -- <prompt|-> at the end: the prompt goes after -- as one argument, e.g. -- "fix the README", or -- - to read stdin`,
    );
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
function remoteTimeoutOutput(requestId: string, reason: string, mode: WorkerMode = "read-only") {
  return {
    schemaVersion: SCHEMA_VERSION,
    handle: `unknown:${requestId}`,
    aliases: [],
    agent: "unknown",
    nativeId: null,
    status: "unknown",
    result: null,
    reason,
    cwd: "",
    model: null,
    effort: null,
    startedAt: null,
    finishedAt: null,
    lastOutputAt: null,
    turns: [],
    board: null,
    mode,
    worktree: null,
    requestId,
  };
}
// The person's view of a remote call: which device, and how long the reply may take.
function askingRemote(command: string, device: string, op: string, limit: number): void {
  progress(command, `${device} の casm serve に ${op} を頼み、返事を待つ${upTo(limit)}`);
}
function launched(command: string, record: SessionRecord, background: boolean): void {
  const output = sessionOutput(record);
  progress(
    command,
    background
      ? `${output.handle} を裏で動かした。終わりを待つなら casm wait ${output.handle}`
      : `${output.handle} が動き出した（${output.mode}${output.worktree ? `、${output.worktree.path}` : ""}）。終わるまで待つ（Ctrl-C で待つのをやめても worker は動き続ける）`,
  );
}
function ended(command: string, output: SessionOutput): void {
  progress(
    command,
    `${output.handle} は ${output.status}${output.reason ? `（${output.reason.slice(0, 200)}）` : ""}`,
  );
}
function withDevicePrefix(output: SessionOutput, device: string): SessionOutput {
  return {
    ...output,
    handle: `${device}/${output.handle}`,
    aliases: output.aliases.map((alias) => `${device}/${alias}`),
  };
}
registerCommand("spawn", async (args) => {
  const parsed = argumentsFor(
    args,
    [
      "--cwd",
      "--model",
      "--effort",
      "--timeout",
      "--board",
      "--device",
      "--reply-timeout",
      "--request-id",
    ],
    ["--write", "--in-place", "--read-only", "--background"],
    true,
  );
  const agent = one(parsed);
  const picked = ["--read-only", "--in-place", "--write"].filter((flag) => parsed.flags.has(flag));
  if (agent === CLOUD_AGENT) {
    if (picked.length > 0)
      throw failure(2, `claude-cloud writes on its own cloud branch; drop ${picked.join(", ")}`);
    if (parsed.values["--device"] !== undefined)
      throw failure(2, "--device is not supported for claude-cloud");
  }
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
  const workerTimeout = seconds(parsed.values["--timeout"], 1800);
  const device = parsed.values["--device"];
  if (device !== undefined) {
    if (parsed.flags.has("--background"))
      throw failure(2, "--background cannot be used with --device");
    if (board !== undefined && board !== "none")
      throw failure(2, "--board cannot be used with --device");
    const replyTimeout = seconds(parsed.values["--reply-timeout"], 60);
    const requestId = buildRequestId(parsed.values["--request-id"]);
    const cwd = parsed.values["--cwd"] ?? process.cwd();
    askingRemote("spawn", device, "spawn", replyTimeout);
    const rpc = await remoteRpc(
      device,
      {
        protocol: 1,
        requestId,
        op: "spawn",
        agent: agent as Agent,
        prompt: parsed.text!,
        cwd,
        mode,
        write: mode !== "read-only",
        ...(parsed.values["--model"] === undefined ? {} : { model: parsed.values["--model"] }),
        ...(parsed.values["--effort"] === undefined ? {} : { effort: parsed.values["--effort"] }),
        workerTimeout,
        deadline: Date.now() + replyTimeout * 1000,
        from: whoami(process.env) ?? "unknown",
        depth: currentDepth(process.env),
      },
      replyTimeout,
      process.env,
    );
    if (rpc.timedOut) {
      json(remoteTimeoutOutput(requestId, "remote spawn reply timed out; not retried", mode));
      return 8;
    }
    if (rpc.response.recovery) process.stderr.write(`casm: ${rpc.response.recovery}\n`);
    if (!rpc.response.ok) {
      throw failure(rpc.response.exitCode ?? 1, rpc.response.error ?? "remote spawn rejected");
    }
    const output = withDevicePrefix(rpc.response.result as SessionOutput, device);
    ended("spawn", output);
    json(output);
    return rpc.response.exitCode ?? (output.status === "failed" ? 1 : 0);
  }
  const background = parsed.flags.has("--background");
  const record = await start({
    agent: agent as Agent,
    prompt: parsed.text!,
    mode,
    cwd: parsed.values["--cwd"] ?? process.cwd(),
    ...(parsed.values["--model"] === undefined ? {} : { model: parsed.values["--model"] }),
    ...(parsed.values["--effort"] === undefined ? {} : { effort: parsed.values["--effort"] }),
    timeout: workerTimeout,
    background,
    ...(board === undefined ? {} : { board }),
    onLaunched: (running) => launched("spawn", running, background),
  });
  if (!background) ended("spawn", sessionOutput(record));
  json(sessionOutput(record));
  return record.status === "failed" ? 1 : 0;
});
registerCommand("open", async (args) => {
  assertOpenDepth(process.env);
  const parsed = argumentsFor(
    args,
    ["--cwd", "--model", "--device", "--reply-timeout", "--request-id"],
    [],
    true,
  );
  const agent = one(parsed);
  const device = parsed.values["--device"];
  if (device !== undefined) {
    if (!["claude", "codex", "agy"].includes(agent))
      throw failure(2, `Unsupported open agent: ${agent}`);
    const model = parsed.values["--model"];
    if (model !== undefined && (!/^[A-Za-z0-9._:/-]+$/.test(model) || model.startsWith("-")))
      throw failure(2, "Invalid --model");
    const prompt = parsed.text!;
    if (prompt === "") throw failure(2, "Prompt is empty");
    if (Buffer.byteLength(prompt, "utf8") > 100 * 1024) throw failure(2, "Prompt exceeds 100 KiB");
    const cwd = parsed.values["--cwd"];
    if (cwd === undefined) throw failure(2, "--cwd is required for remote open");
    const replyTimeout = seconds(parsed.values["--reply-timeout"], 60);
    const requestId = buildRequestId(parsed.values["--request-id"]);
    askingRemote("open", device, "open", replyTimeout);
    const rpc = await remoteRpc(
      device,
      {
        protocol: 1,
        requestId,
        op: "open",
        agent: agent as Agent,
        prompt,
        cwd,
        ...(model === undefined ? {} : { model }),
        deadline: Date.now() + replyTimeout * 1000,
        from: whoami(process.env) ?? "unknown",
        depth: currentDepth(process.env),
      },
      replyTimeout,
      process.env,
    );
    if (rpc.timedOut) {
      json({ requestId, state: "unknown" });
      process.stderr.write("casm: retry with the same --request-id to use the saved response\n");
      return 8;
    }
    if (rpc.response.recovery) process.stderr.write(`casm: ${rpc.response.recovery}\n`);
    if (!rpc.response.ok)
      throw failure(rpc.response.exitCode ?? 1, rpc.response.error ?? "remote open rejected");
    const output = rpc.response.result as OpenOutput;
    json({
      ...output,
      handle: output.handle === null ? null : `${device}/${output.handle}`,
      displayName: `${device}/${output.displayName}`,
    });
    if (rpc.response.error) process.stderr.write(`casm: ${rpc.response.error}\n`);
    return rpc.response.exitCode ?? 0;
  }
  progress("open", `${agent} のセッションを開く`);
  const result = await openSession({
    agent,
    prompt: parsed.text!,
    origin: { kind: "local-cli", terminal: process.stderr.isTTY === true },
    ...(parsed.values["--cwd"] === undefined ? {} : { cwd: parsed.values["--cwd"] }),
    ...(parsed.values["--model"] === undefined ? {} : { model: parsed.values["--model"] }),
    ...(parsed.values["--device"] === undefined ? {} : { device: parsed.values["--device"] }),
  });
  json(result.output);
  if (result.notice !== null) process.stderr.write(`casm: ${result.notice}\n`);
  return result.exitCode;
});
// Open sessions live outside the worker records; only local handles can name one.
function openFor(handle: string) {
  const target = parseHandle(handle);
  return target.device === null && !("kind" in target) ? lookupOpen(handle) : null;
}
registerCommand("resume", async (args) => {
  const collect = args.includes("--collect");
  const parsed = argumentsFor(
    args,
    ["--timeout", "--reply-timeout", "--request-id"],
    ["--background", "--collect"],
    !collect,
  );
  if (collect && parsed.text !== null) throw failure(2, "--collect takes no prompt");
  const handle = one(parsed);
  if (openFor(handle) !== null) refuseOpenHandle();
  const target = parseHandle(handle);
  const workerTimeout = seconds(parsed.values["--timeout"], 1800);
  if (target.device !== null && !("kind" in target)) {
    const replyTimeout = seconds(parsed.values["--reply-timeout"], 60);
    const requestId = buildRequestId(parsed.values["--request-id"]);
    askingRemote("resume", target.device, "resume", replyTimeout);
    const rpc = await remoteRpc(
      target.device,
      {
        protocol: 1,
        requestId,
        op: "resume",
        targetHandle: `${target.agent}:${target.nativeId}`,
        prompt: parsed.text!,
        workerTimeout,
        deadline: Date.now() + replyTimeout * 1000,
        from: whoami(process.env) ?? "unknown",
        depth: currentDepth(process.env),
      },
      replyTimeout,
      process.env,
    );
    if (rpc.timedOut) {
      json(remoteTimeoutOutput(requestId, "remote resume reply timed out; not retried"));
      return 8;
    }
    if (rpc.response.recovery) process.stderr.write(`casm: ${rpc.response.recovery}\n`);
    if (!rpc.response.ok) {
      throw failure(rpc.response.exitCode ?? 1, rpc.response.error ?? "remote resume rejected");
    }
    const output = withDevicePrefix(rpc.response.result as SessionOutput, target.device);
    ended("resume", output);
    json(output);
    return rpc.response.exitCode ?? (output.status === "done" ? 0 : 1);
  }
  const background = parsed.flags.has("--background");
  const record = await resume(
    handle,
    parsed.text ?? "",
    workerTimeout,
    process.env,
    undefined,
    undefined,
    background,
    collect,
    (running) => launched("resume", running, background),
  );
  if (!background) ended("resume", sessionOutput(record));
  json(sessionOutput(record));
  return record.status === "done" || record.status === "running" ? 0 : 1;
});
registerCommand("status", async (args) => {
  const parsed = argumentsFor(args, ["--reply-timeout"], []);
  const handle = one(parsed);
  const open = openFor(handle);
  if (open !== null) {
    json(await openOutputFor(open, process.env));
    return 0;
  }
  const target = parseHandle(handle);
  if (target.device !== null && !("kind" in target)) {
    const replyTimeout = seconds(parsed.values["--reply-timeout"], 60);
    const requestId = buildRequestId();
    askingRemote("status", target.device, "status", replyTimeout);
    const rpc = await remoteRpc(
      target.device,
      {
        protocol: 1,
        requestId,
        op: "status",
        targetHandle: `${target.agent}:${target.nativeId}`,
        deadline: Date.now() + replyTimeout * 1000,
        from: whoami(process.env) ?? "unknown",
        depth: currentDepth(process.env),
      },
      replyTimeout,
      process.env,
    );
    if (rpc.timedOut) {
      json(remoteTimeoutOutput(requestId, "remote status reply timed out; not retried"));
      return 8;
    }
    if (rpc.response.recovery) process.stderr.write(`casm: ${rpc.response.recovery}\n`);
    if (!rpc.response.ok) {
      throw failure(rpc.response.exitCode ?? 1, rpc.response.error ?? "remote status rejected");
    }
    const output = rpc.response.result as SessionOutput | OpenOutput;
    if ("kind" in output && output.kind === "open")
      json({
        ...output,
        handle: output.handle === null ? null : `${target.device}/${output.handle}`,
        displayName: `${target.device}/${output.displayName}`,
      });
    else json(withDevicePrefix(output as SessionOutput, target.device));
    return 0;
  }
  json(sessionOutput(status(handle)));
  return 0;
});
registerCommand("ls", async (args) => {
  const parsed = argumentsFor(args, ["--device"], ["--json"]);
  if (parsed.positionals.length !== 0) throw failure(2, "ls takes no positional arguments");
  const device = parsed.values["--device"];
  if (device !== undefined) {
    const requestId = buildRequestId();
    askingRemote("ls", device, "list", 60);
    const rpc = await remoteRpc(
      device,
      {
        protocol: 1,
        requestId,
        op: "list",
        deadline: Date.now() + 60_000,
        from: whoami(process.env) ?? "unknown",
        depth: currentDepth(process.env),
      },
      60,
      process.env,
    );
    if (rpc.timedOut) {
      json({ requestId, state: "unknown" });
      return 8;
    }
    if (rpc.response.recovery) process.stderr.write(`casm: ${rpc.response.recovery}\n`);
    if (!rpc.response.ok)
      throw failure(rpc.response.exitCode ?? 1, rpc.response.error ?? "remote list rejected");
    const rows = (rpc.response.result as (SessionOutput | OpenOutput)[]).map((row) =>
      "kind" in row && row.kind === "open"
        ? {
            ...row,
            handle: row.handle === null ? null : `${device}/${row.handle}`,
            displayName: `${device}/${row.displayName}`,
          }
        : withDevicePrefix(row as SessionOutput, device),
    );
    if (parsed.flags.has("--json")) json(rows);
    else for (const row of rows) process.stdout.write(`${row.handle}\t${row.status}\n`);
    return rpc.response.exitCode ?? 0;
  }
  const workers = sessions().map((record) => ({ ...sessionOutput(record), kind: "worker" }));
  const opens = await listOpen(ensureState(), process.env);
  if (parsed.flags.has("--json")) json([...workers, ...opens]);
  else {
    for (const record of workers) process.stdout.write(`${record.handle}\t${record.status}\n`);
    // JSON.stringify keeps tabs and newlines in a cwd from breaking rows and columns.
    for (const open of opens)
      process.stdout.write(
        `${open.displayName}\t${open.status}\t${open.agent}\t${JSON.stringify(open.cwd)}\n`,
      );
  }
  return 0;
});
registerCommand("wait", async (args) => {
  const parsed = argumentsFor(args, ["--timeout", "--reply-timeout"], ["--any"]);
  if (parsed.positionals.length === 0) throw failure(2, "Expected at least one handle");
  for (const handle of parsed.positionals) if (openFor(handle) !== null) refuseOpenHandle();
  const waitTimeout = seconds(parsed.values["--timeout"], Infinity);
  if (parsed.positionals.length === 1) {
    const handle = parsed.positionals[0]!;
    const target = parseHandle(handle);
    if (target.device !== null && !("kind" in target)) {
      const replyTimeout = seconds(parsed.values["--reply-timeout"], 60);
      const requestId = buildRequestId();
      askingRemote("wait", target.device, "wait", replyTimeout);
      const rpc = await remoteRpc(
        target.device,
        {
          protocol: 1,
          requestId,
          op: "wait",
          targetHandle: `${target.agent}:${target.nativeId}`,
          ...(Number.isFinite(waitTimeout) ? { workerTimeout: waitTimeout } : {}),
          deadline: Date.now() + replyTimeout * 1000,
          from: whoami(process.env) ?? "unknown",
          depth: currentDepth(process.env),
        },
        replyTimeout,
        process.env,
      );
      if (rpc.timedOut) {
        json(remoteTimeoutOutput(requestId, "remote wait reply timed out; not retried"));
        return 8;
      }
      if (!rpc.response.ok) {
        throw failure(rpc.response.exitCode ?? 1, rpc.response.error ?? "remote wait rejected");
      }
      const output = withDevicePrefix(rpc.response.result as SessionOutput, target.device);
      ended("wait", output);
      json(output);
      return rpc.response.exitCode ?? (output.status === "done" ? 0 : 1);
    }
  }
  const any = parsed.flags.has("--any");
  const several = parsed.positionals.length > 1 ? (any ? "どれかが" : "全部が") : "が";
  progress("wait", `${parsed.positionals.join(" ")} ${several}終わるのを待つ${upTo(waitTimeout)}`);
  if (parsed.positionals.length === 1) {
    const result = await wait(parsed.positionals[0]!, waitTimeout);
    if (result.exitCode === 10) progress("wait", "時間切れ（worker は動き続けている）");
    else ended("wait", sessionOutput(result.record));
    json(sessionOutput(result.record));
    return result.exitCode;
  }
  const result = await waitMany(parsed.positionals, {
    any,
    timeout: waitTimeout,
    onFinish: (record) => ended("wait", sessionOutput(record)),
  });
  if (result.exitCode === 10) progress("wait", "時間切れ（worker は動き続けている）");
  json(result.records.map(sessionOutput));
  return result.exitCode;
});
registerCommand("cancel", async (args) => {
  const handle = one(argumentsFor(args, [], []));
  if (openFor(handle) !== null) refuseOpenHandle();
  if (status(handle).status === "running") progress("cancel", `${handle} を止める`);
  const record = await cancel(handle);
  json(sessionOutput(record));
  return 0;
});
registerCommand("send", async (args) => {
  const parsed = argumentsFor(
    args,
    ["--from", "--via", "--wait", "--reply-timeout", "--request-id"],
    [],
    true,
  );
  const via = parsed.values["--via"];
  if (via !== undefined && via !== "live" && via !== "mailbox")
    throw failure(2, "--via must be live or mailbox");
  const waitSec =
    parsed.values["--wait"] === undefined ? undefined : seconds(parsed.values["--wait"], 20);
  const replyTimeout =
    parsed.values["--reply-timeout"] === undefined
      ? undefined
      : seconds(parsed.values["--reply-timeout"], 60);
  const targetHandle = one(parsed);
  const target = targetHandle.startsWith("@") ? null : parseHandle(targetHandle);
  if (target !== null && !("kind" in target) && target.device !== null) {
    const timeout = replyTimeout ?? 60;
    const requestId = buildRequestId(parsed.values["--request-id"]);
    askingRemote("send", target.device, "send", timeout);
    const rpc = await remoteRpc(
      target.device,
      {
        protocol: 1,
        requestId,
        op: "send",
        targetHandle: `${target.agent}:${target.nativeId}`,
        message: parsed.text!,
        from: sender(parsed.values["--from"], process.env),
        deadline: Date.now() + timeout * 1000,
        depth: currentDepth(process.env),
      },
      timeout,
      process.env,
    );
    if (rpc.timedOut) {
      json({ route: "mailbox", state: "unknown", messageId: requestId });
      process.stderr.write(
        "casm: remote send reply timed out; acceptance is unknown; not retried\n",
      );
      return 8;
    }
    if (rpc.response.recovery) process.stderr.write(`casm: ${rpc.response.recovery}\n`);
    if (!rpc.response.ok)
      throw failure(rpc.response.exitCode ?? 1, rpc.response.error ?? "remote send rejected");
    json(rpc.response.result as object);
    return rpc.response.exitCode ?? 0;
  }
  progress(
    "send",
    `${targetHandle} へ送る${waitSec === undefined ? "" : `（返事を最大 ${waitSec} 秒待つ）`}`,
  );
  const result = await send({
    target: targetHandle,
    message: parsed.text!,
    origin: { kind: "local-cli", terminal: process.stderr.isTTY === true },
    ...(via === undefined ? {} : { via }),
    ...(parsed.values["--from"] === undefined ? {} : { from: parsed.values["--from"] }),
    ...(waitSec === undefined ? {} : { wait: waitSec }),
    ...(replyTimeout === undefined ? {} : { replyTimeout }),
    ...(parsed.values["--request-id"] === undefined
      ? {}
      : { requestId: parsed.values["--request-id"] }),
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
registerCommand("peers", async (args) => {
  const parsed = argumentsFor(args, [], ["--json"]);
  if (parsed.positionals.length !== 0) throw failure(2, "peers takes no positional arguments");
  progress("peers", "torifune と各端末の casm serve に問い合わせる");
  const list = await peers(process.env);
  if (parsed.flags.has("--json")) json(list);
  else {
    for (const dev of list) {
      const label = dev.label ? ` (${dev.label})` : "";
      for (const s of dev.tfSessions) {
        process.stdout.write(`${s.handle}\t${s.kind}\t${s.state}${label}\n`);
      }
      for (const h of dev.casmHandles) {
        process.stdout.write(`${h}\tcasm\tlocal-record${label}\n`);
      }
    }
  }
  return 0;
});
registerCommand("serve", async (args) => {
  const parsed = argumentsFor(args, ["--poll-ms"], []);
  if (parsed.positionals.length !== 0) throw failure(2, "serve takes no positional arguments");
  const pollMs =
    parsed.values["--poll-ms"] === undefined ? 500 : Number(parsed.values["--poll-ms"]);
  if (!Number.isFinite(pollMs) || pollMs <= 0) {
    throw failure(2, "--poll-ms must be positive milliseconds");
  }
  await runServe({ pollMs }, process.env, undefined, (text) => stamped("serve", text));
  return 0;
});
registerCommand("whoami", async (args) => {
  if (args.length !== 0) throw failure(2, "whoami takes no arguments");
  const self = whoami(process.env);
  if (self === null) throw failure(9, "Cannot determine current session handle (set CASM_SELF)");
  process.stdout.write(`${self}\n`);
  return 0;
});

for (const [name, run] of Object.entries(projectCommands)) registerCommand(name, run);

// The usage lines of one worker command (spawn, resume, ...), as listed in WORKER_USAGE.
function workerUsage(name: string): string {
  return WORKER_USAGE.split("\n")
    .filter((line) => {
      const trimmed = line.trimStart();
      return trimmed === name || trimmed.startsWith(`${name} `);
    })
    .map((line) => `  casm ${line.trimStart()}`)
    .join("\n");
}
const isHelp = (arg: string): boolean => arg === "-h" || arg === "--help";
// What follows an exit-2 error: the command's own usage, not the whole USAGE.
function usageHint(name: string, message: string): string {
  if (Object.hasOwn(projectCommands, name))
    return message.startsWith("usage:")
      ? `説明と例: casm ${name} --help\n`
      : `usage: casm ${name} --help（説明と例）\n`;
  const lines = workerUsage(name);
  if (lines === "") return "usage: casm --help\n";
  return `usage:\n${lines}\n全体の使い方: casm --help\n`;
}

export async function main(argv: string[]): Promise<number> {
  const [name, ...rest] = argv;
  if (name === undefined || isHelp(name) || (name === "help" && rest.length === 0)) {
    process.stdout.write(`${USAGE}\n`);
    return name === undefined ? 2 : 0;
  }
  // casm help <command> is casm <command> --help.
  if (name === "help") return await main([rest[0]!, "--help"]);
  const run = Object.hasOwn(commands, name) ? commands[name] : undefined;
  if (run === undefined) {
    process.stderr.write(`casm: unknown command: ${name}\nusage: casm --help\n`);
    return 2;
  }
  // Worker commands answer --help here; project commands answer it themselves.
  if (!Object.hasOwn(projectCommands, name)) {
    const end = rest.indexOf("--");
    if ((end === -1 ? rest : rest.slice(0, end)).some(isHelp)) {
      const lines = workerUsage(name);
      process.stdout.write(
        `usage:\n${lines === "" ? `  casm ${name}` : lines}\n全体の使い方: casm --help\n`,
      );
      return 0;
    }
  }
  try {
    // Reject ambiguous roots before even a read-only command can initialize state.
    stateDirectory();
    configDirectory();
    return await run(rest);
  } catch (error) {
    const code =
      error instanceof Error && "exitCode" in error && typeof error.exitCode === "number"
        ? error.exitCode
        : 1;
    const message = errorMessage(error as Error);
    process.stderr.write(`casm: ${message}\n${code === 2 ? usageHint(name, message) : ""}`);
    return code;
  }
}

if (import.meta.main) {
  try {
    normalizeEnv(process.env);
  } catch (error) {
    process.stderr.write(`casm: ${errorMessage(error as Error)}\n`);
    process.exit(error instanceof Error && "exitCode" in error && error.exitCode === 6 ? 6 : 2);
  }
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
  } else if (process.argv[2] === "__verify") {
    try {
      if (process.argv[6] === "preview") {
        const { runPreview } = await import("./project/preview.ts");
        await runPreview(process.argv[3]!, process.argv[4]!, process.argv[5]!, Number(process.argv[7]));
      } else await runVerify(process.argv[3]!, process.argv[4]!, process.argv[5]!);
    } catch (error) {
      process.stderr.write(`casm verify: ${errorMessage(error as Error)}\n`);
      process.exitCode = 1;
    }
  } else if (process.argv[2] === "__cloud-turn") {
    try {
      await cloudTurn(process.env);
    } catch (error) {
      process.stderr.write(`casm cloud: ${errorMessage(error as Error)}\n`);
      process.exitCode = 1;
    }
  } else if (process.argv[2] === "__open-agy-host" && process.send !== undefined) {
    process.once("message", async (request) => {
      try {
        await runAgyHost(process.argv[3]!, process.argv[4]!, request);
      } catch (error) {
        process.send?.({ error: errorMessage(error as Error) });
        process.exitCode = 1;
        process.disconnect?.();
      }
    });
  } else process.exitCode = await main(process.argv.slice(2));
}
