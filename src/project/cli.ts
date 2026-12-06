// casm project: CLI commands (project init, thread, answer, say, inbox, hub, coordinator).
import { readFileSync } from "node:fs";
import { failure, ensureState } from "../state.ts";
import type { WorkerMode } from "../worktree.ts";
import { renew } from "./coordinator.ts";
import { answer, close, originOf, requireHuman, say, send } from "./human.ts";
import type { Tty } from "./human.ts";
import { runHub } from "./hub.ts";
import { watch } from "./watch.ts";
import { loadWebConfig, publicOrigin } from "./web/config.ts";
import { createEnrollToken, listCredentials, revokeCredential } from "./web/credentials.ts";
import { startNotify } from "./web/notify.ts";
import { browserOpener, listening, openInBrowser, windowUrl } from "./web/open.ts";
import { startWeb } from "./web/server.ts";
import {
  inboxJson,
  inboxText,
  threadEvents,
  threadListJson,
  threadListText,
  threadText,
} from "./render.ts";
import { putByPerson, listShelf } from "./files.ts";
import { indexText, topicBody, writeByPerson } from "./memory.ts";
import {
  append,
  checkName,
  checkThread,
  initProject,
  listProjects,
  readConfig,
  readEvents,
} from "./store.ts";
import { allThreads, newThread, threadView } from "./thread.ts";

type Parsed = {
  positionals: string[];
  values: Record<string, string[]>;
  flags: Set<string>;
  text: string | null;
  stdinBody: boolean;
};
export function parse(
  args: string[],
  values: string[],
  flags: string[],
  needsText = false,
): Parsed {
  const result: Parsed = {
    positionals: [],
    values: {},
    flags: new Set(),
    text: null,
    stdinBody: false,
  };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--") {
      const rest = args.slice(index + 1);
      if (!needsText || rest.length !== 1) throw failure(2, "Expected one text after --");
      result.stdinBody = rest[0] === "-";
      result.text = result.stdinBody ? readFileSync(0, "utf8") : rest[0]!;
      break;
    }
    if (flags.includes(arg)) result.flags.add(arg);
    else if (values.includes(arg)) {
      const value = args[++index];
      if (value === undefined || value.startsWith("--"))
        throw failure(2, `Missing value for ${arg}`);
      (result.values[arg] ??= []).push(value);
    } else if (arg.startsWith("-")) throw failure(2, `Unknown option: ${arg}`);
    else result.positionals.push(arg);
  }
  if (needsText && result.text === null) throw failure(2, "Expected -- <text|->");
  return result;
}
const value = (parsed: Parsed, name: string): string | undefined => parsed.values[name]?.at(-1);
function tty(): Tty {
  return { stdin: process.stdin.isTTY === true, stderr: process.stderr.isTTY === true };
}
function json(output: unknown): void {
  process.stdout.write(`${JSON.stringify(output)}\n`);
}
function positionals(parsed: Parsed, count: number, usage: string): string[] {
  if (parsed.positionals.length !== count) throw failure(2, `usage: ${usage}`);
  return parsed.positionals;
}

export const PROJECT_USAGE = `  project init <name> --cwd <repo> [--coordinator claude|codex|agy] [--agents <a,b,...>]
  project list [--json]
  thread new <project> <agent> [--title <t>] [--after <thread>]... [--read-only|--in-place] [--cwd <dir>] [--model <m>] [--effort <e>] -- <brief|->
  thread send <project> <thread> -- <message|->
  thread list <project> [--json]
  thread read <project> <thread> [--json]
  thread close <project> <thread> [--verdict adopted|patched|redone|discarded]   (person only)
  say <project> -- <message|->
  answer <project> <card> <number>   (person only)
  inbox <project> [--json]
  watch <project>   (keeps the inbox on screen; the person answers cards there)
  web   (the web window on 127.0.0.1 for Tailscale Serve; needs web.json)
  web open [<project>] [--print]   (the running window's URL; opens it in this desktop's browser)
  web enroll | web passkeys | web revoke <id>   (enroll and revoke: person only)
  hub run [--project <p>] [--once] [--max-concurrent <n>]
  coordinator renew <project>   (person only)
  memory read <project> [<topic>]
  memory write <project> <topic> [--append] [--description <d>] -- <text|->   (person only)
  files list <project>
  files add <project> <name> <source-file>   (person only)`;

export const projectCommands: Record<string, (args: string[]) => Promise<number>> = {
  project: async (args) => {
    const [sub, ...rest] = args;
    if (sub === "list") {
      const parsed = parse(rest, [], ["--json"]);
      positionals(parsed, 0, "casm project list [--json]");
      const dir = ensureState();
      const rows = listProjects(dir).map((name) => {
        const config = readConfig(dir, name);
        const threads = allThreads(dir, name).filter((view) => view.role === "thread");
        return {
          name,
          repo: config.repo,
          coordinator: config.coordinator,
          threads: threads.length,
          open: threads.filter((view) => view.state !== "done").length,
        };
      });
      if (parsed.flags.has("--json")) json(rows);
      else
        process.stdout.write(
          rows.length === 0
            ? "（プロジェクトはまだない。casm project init で作る）\n"
            : `${rows.map((r) => `${r.name}  スレッド ${r.threads}（閉じていない ${r.open}）  ${r.repo}`).join("\n")}\n`,
        );
      return 0;
    }
    if (sub !== "init") throw failure(2, "usage: casm project init|list ...");
    const parsed = parse(rest, ["--cwd", "--coordinator", "--agents"], []);
    const [name] = positionals(parsed, 1, "casm project init <name> --cwd <repo>");
    checkName(name!);
    const cwd = value(parsed, "--cwd");
    if (cwd === undefined) throw failure(2, "--cwd is required");
    const agents = value(parsed, "--agents");
    json(
      initProject(ensureState(), {
        name: name!,
        repo: cwd,
        ...(value(parsed, "--coordinator") === undefined
          ? {}
          : { coordinator: value(parsed, "--coordinator")! }),
        ...(agents === undefined ? {} : { agents: agents.split(",").filter(Boolean) }),
      }),
    );
    return 0;
  },
  thread: async (args) => {
    const [sub, ...rest] = args;
    const dir = ensureState();
    if (sub === "new") {
      const parsed = parse(
        rest,
        ["--title", "--cwd", "--model", "--effort", "--after"],
        ["--read-only", "--in-place"],
        true,
      );
      const [project, agent] = positionals(
        parsed,
        2,
        "casm thread new <project> <agent> -- <brief|->",
      );
      checkName(project!);
      if (parsed.flags.has("--read-only") && parsed.flags.has("--in-place"))
        throw failure(2, "Choose one of: --read-only, --in-place");
      const mode: WorkerMode = parsed.flags.has("--read-only")
        ? "read-only"
        : parsed.flags.has("--in-place")
          ? "in-place"
          : "worktree";
      const after = parsed.values["--after"] ?? [];
      for (const id of after) checkThread(id, false);
      const created = await newThread(dir, process.env, {
        project: project!,
        agent: agent!,
        brief: parsed.text!,
        mode,
        origin: originOf(process.env, tty(), parsed.stdinBody),
        ...(value(parsed, "--title") === undefined ? {} : { title: value(parsed, "--title")! }),
        ...(value(parsed, "--cwd") === undefined ? {} : { cwd: value(parsed, "--cwd")! }),
        ...(value(parsed, "--model") === undefined ? {} : { model: value(parsed, "--model")! }),
        ...(value(parsed, "--effort") === undefined ? {} : { effort: value(parsed, "--effort")! }),
        ...(after.length === 0 ? {} : { after }),
      });
      json({ thread: created.thread, handle: created.handle, state: created.state });
      return 0;
    }
    if (sub === "send") {
      const parsed = parse(rest, [], [], true);
      const [project, thread] = positionals(
        parsed,
        2,
        "casm thread send <project> <thread> -- <message|->",
      );
      checkName(project!);
      const event = send(
        dir,
        project!,
        thread!,
        parsed.text!,
        process.env,
        tty(),
        parsed.stdinBody,
      );
      json({ seq: event.seq, origin: event.origin, vouched: event.vouched === true });
      return 0;
    }
    if (sub === "list") {
      const parsed = parse(rest, [], ["--json"]);
      const [project] = positionals(parsed, 1, "casm thread list <project> [--json]");
      checkName(project!);
      readConfig(dir, project!);
      const list = allThreads(dir, project!);
      if (parsed.flags.has("--json")) json(threadListJson(list));
      else process.stdout.write(threadListText(list));
      return 0;
    }
    if (sub === "read") {
      const parsed = parse(rest, [], ["--json"]);
      const [project, thread] = positionals(parsed, 2, "casm thread read <project> <thread>");
      checkName(project!);
      checkThread(thread!);
      threadView(dir, project!, thread!);
      const events = threadEvents(readEvents(dir, project!), thread!);
      if (parsed.flags.has("--json")) json(events);
      else process.stdout.write(threadText(events));
      return 0;
    }
    if (sub === "close") {
      const parsed = parse(rest, ["--verdict"], []);
      const [project, thread] = positionals(parsed, 2, "casm thread close <project> <thread>");
      checkName(project!);
      const event = close(dir, project!, thread!, value(parsed, "--verdict"), process.env, tty());
      json({ seq: event.seq, thread });
      return 0;
    }
    throw failure(2, "usage: casm thread new|send|list|read|close ...");
  },
  say: async (args) => {
    const parsed = parse(args, [], [], true);
    const [project] = positionals(parsed, 1, "casm say <project> -- <message|->");
    checkName(project!);
    const event = say(ensureState(), project!, parsed.text!, process.env, tty(), parsed.stdinBody);
    json({ seq: event.seq, origin: event.origin, vouched: event.vouched === true });
    return 0;
  },
  answer: async (args) => {
    const parsed = parse(args, [], []);
    const [project, card, option] = positionals(parsed, 3, "casm answer <project> <card> <number>");
    checkName(project!);
    json(answer(ensureState(), project!, card!, option!, process.env, tty()));
    return 0;
  },
  inbox: async (args) => {
    const parsed = parse(args, [], ["--json"]);
    const [project] = positionals(parsed, 1, "casm inbox <project>");
    checkName(project!);
    const dir = ensureState();
    const events = readEvents(dir, project!);
    const list = allThreads(dir, project!);
    if (parsed.flags.has("--json")) json(inboxJson(list, events));
    else process.stdout.write(inboxText(project!, list, events, readConfig(dir, project!)));
    return 0;
  },
  web: async (args) => {
    const [sub, ...rest] = args;
    const dir = ensureState();
    if (sub === undefined) {
      const config = loadWebConfig(dir);
      if (await listening(config.port))
        throw failure(
          1,
          `casm web is already running on 127.0.0.1:${config.port}; open ${windowUrl(config, null)} (or run casm web open)`,
        );
      const server = await startWeb(dir, config);
      const stopNotify = config.notify.ntfy === null ? () => {} : startNotify(dir, config);
      process.stderr.write(
        `casm web: listening on 127.0.0.1:${config.port}; publish it with\n  tailscale serve --bg --https=${config.httpsPort} http://127.0.0.1:${config.port}\nthen open ${publicOrigin(config)}/\n`,
      );
      await new Promise<void>((resolve) => {
        const stop = (): void => {
          stopNotify();
          void server.close().then(resolve);
        };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
      return 0;
    }
    if (sub === "open") {
      const parsed = parse(rest, [], ["--print"]);
      if (parsed.positionals.length > 1)
        throw failure(2, "usage: casm web open [<project>] [--print]");
      const [project] = parsed.positionals;
      if (project !== undefined) checkName(project);
      const config = loadWebConfig(dir);
      const url = windowUrl(config, project ?? null);
      process.stdout.write(`${url}\n`);
      if (!(await listening(config.port)))
        process.stderr.write(
          `casm web is not running on 127.0.0.1:${config.port}. Start its service, or run casm web in another terminal; then publish it once with\n  tailscale serve --bg --https=${config.httpsPort} http://127.0.0.1:${config.port}\n`,
        );
      const opener = parsed.flags.has("--print")
        ? null
        : browserOpener(process.platform, process.env);
      if (opener !== null) openInBrowser(opener, url);
      return 0;
    }
    if (sub === "enroll") {
      positionals(parse(rest, [], []), 0, "casm web enroll");
      requireHuman(process.env, tty(), "web enroll");
      const config = loadWebConfig(dir);
      const token = createEnrollToken(dir);
      process.stdout.write(
        `Open this on the device that should hold the passkey (valid 10 minutes, once):\n${publicOrigin(config)}/enroll#${token}\n`,
      );
      return 0;
    }
    if (sub === "passkeys") {
      positionals(parse(rest, [], []), 0, "casm web passkeys");
      json(listCredentials(dir).map(({ id, name, createdAt }) => ({ id, name, createdAt })));
      return 0;
    }
    if (sub === "revoke") {
      const [id] = positionals(parse(rest, [], []), 1, "casm web revoke <passkey id>");
      requireHuman(process.env, tty(), "web revoke");
      json(revokeCredential(dir, id!).map(({ id: removed, name }) => ({ id: removed, name })));
      return 0;
    }
    throw failure(2, "usage: casm web [open|enroll|passkeys|revoke <id>]");
  },
  watch: async (args) => {
    const parsed = parse(args, [], []);
    const [project] = positionals(parsed, 1, "casm watch <project>");
    checkName(project!);
    const ms = Number(process.env.CASM_WATCH_MS);
    return await watch(
      ensureState(),
      project!,
      process.env,
      tty(),
      Number.isFinite(ms) && ms > 0 ? ms : 1000,
    );
  },
  hub: async (args) => {
    const [sub, ...rest] = args;
    if (sub !== "run") throw failure(2, "usage: casm hub run [--project <p>] [--once]");
    const parsed = parse(rest, ["--project", "--max-concurrent"], ["--once"]);
    positionals(parsed, 0, "casm hub run [--project <p>] [--once] [--max-concurrent <n>]");
    const project = value(parsed, "--project");
    if (project !== undefined) checkName(project);
    const raw = value(parsed, "--max-concurrent") ?? "3";
    if (!/^[0-9]+$/.test(raw) || Number(raw) < 1 || Number(raw) > 16)
      throw failure(2, "--max-concurrent must be 1-16");
    const result = await runHub(ensureState(), process.env, {
      ...(project === undefined ? {} : { project }),
      once: parsed.flags.has("--once"),
      maxConcurrent: Number(raw),
    });
    json(result);
    return 0;
  },
  coordinator: async (args) => {
    const [sub, ...rest] = args;
    if (sub !== "renew") throw failure(2, "usage: casm coordinator renew <project>");
    const parsed = parse(rest, [], []);
    const [project] = positionals(parsed, 1, "casm coordinator renew <project>");
    checkName(project!);
    json(await renew(ensureState(), process.env, project!, tty()));
    return 0;
  },
  memory: async (args) => {
    const [sub, ...rest] = args;
    const dir = ensureState();
    if (sub === "read") {
      const parsed = parse(rest, [], []);
      const [project, topic] = parsed.positionals;
      if (project === undefined || parsed.positionals.length > 2)
        throw failure(2, "usage: casm memory read <project> [<topic>]");
      checkName(project);
      readConfig(dir, project);
      const text = topic === undefined ? indexText(dir, project) : topicBody(dir, project, topic);
      if (text === null)
        throw failure(3, topic === undefined ? "No memory yet" : `No topic: ${topic}`);
      process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
      return 0;
    }
    if (sub === "write") {
      const parsed = parse(rest, ["--description"], ["--append"], true);
      const [project, topic] = positionals(
        parsed,
        2,
        "casm memory write <project> <topic> -- <text|->",
      );
      checkName(project!);
      requireHuman(process.env, tty(), "memory write");
      const description = value(parsed, "--description");
      json(
        writeByPerson(dir, project!, {
          topic: topic!,
          op: parsed.flags.has("--append") ? "append" : "replace",
          text: parsed.text!,
          ...(description === undefined ? {} : { description }),
        }),
      );
      return 0;
    }
    throw failure(2, "usage: casm memory read|write <project> ...");
  },
  files: async (args) => {
    const [sub, ...rest] = args;
    const dir = ensureState();
    if (sub === "list") {
      const [project] = positionals(parse(rest, [], []), 1, "casm files list <project>");
      checkName(project!);
      readConfig(dir, project!);
      json({ files: listShelf(dir, project!) });
      return 0;
    }
    if (sub === "add") {
      const [project, name, source] = positionals(
        parse(rest, [], []),
        3,
        "casm files add <project> <name> <source-file>",
      );
      checkName(project!);
      requireHuman(process.env, tty(), "files add");
      readConfig(dir, project!);
      json(append(dir, project!, putByPerson(dir, project!, name!, source!)));
      return 0;
    }
    throw failure(2, "usage: casm files list|add <project> ...");
  },
};
