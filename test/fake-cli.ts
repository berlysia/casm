#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { basename } from "node:path";

// Write JSONL to the inherited descriptor even when Node cannot identify the pipe type.
function emitEvent(event: object): void {
  writeFileSync(1, JSON.stringify(event) + "\n");
}

const cmd = basename(process.argv[1]!);
const args = process.argv.slice(2);
if (args.includes("--version")) {
  if (process.env.FAKE_VERSION_LOG) {
    appendFileSync(
      process.env.FAKE_VERSION_LOG,
      `${JSON.stringify({
        command: cmd,
        args,
        secret: process.env.FAKE_API_TOKEN,
        casmApiToken: process.env.CASM_API_TOKEN,
        casmSecret: process.env.CASM_SECRET,
        antigravityKeys: Object.keys(process.env)
          .filter((key) => key.startsWith("ANTIGRAVITY_"))
          .toSorted(),
        normalVar: process.env.FAKE_NORMAL_VAR,
      })}\n`,
    );
  }
  console.log(process.env.FAKE_VERSION || "1.0.1");
  process.exit(0);
}
const logEntry = (extraArgs?: string[]) => {
  if (process.env.FAKE_LOG)
    appendFileSync(
      process.env.FAKE_LOG,
      `${JSON.stringify({
        command: cmd,
        args: extraArgs ?? args,
        self: process.env.CASM_SELF,
        pedum: {
          self: process.env.PEDUM_SELF,
          parent: process.env.PEDUM_PARENT,
          depth: process.env.PEDUM_DEPTH,
          boardAccess: process.env.PEDUM_BOARD_ACCESS,
          tainted: process.env.PEDUM_PROJECT_TAINTED,
          apiToken: process.env.PEDUM_API_TOKEN,
        },
        casmTainted: process.env.CASM_PROJECT_TAINTED,
        parent: process.env.CASM_PARENT,
        depth: process.env.CASM_DEPTH,
        cwd: process.cwd(),
        pid: process.pid,
        board: {
          AGENT_BOARD: process.env.AGENT_BOARD,
          CASM_BOARD: process.env.CASM_BOARD,
          CASM_BOARD_ACCESS: process.env.CASM_BOARD_ACCESS,
        },
        codexHome: process.env.CODEX_HOME,
        configHome: process.env.XDG_CONFIG_HOME,
        disableClaude: process.env.OPENCODE_DISABLE_CLAUDE_CODE,
        secret: process.env.FAKE_API_TOKEN,
        antigravityKeys: Object.keys(process.env)
          .filter((key) => key.startsWith("ANTIGRAVITY_"))
          .toSorted(),
        normalVar: process.env.FAKE_NORMAL_VAR,
        casmApiToken: process.env.CASM_API_TOKEN,
        casmSecret: process.env.CASM_SECRET,
        casmBoardAccess: process.env.CASM_BOARD_ACCESS,
        torifuneBin: process.env.CASM_TORIFUNE_BIN,
      })}\n`,
    );
};
const mode = process.env.FAKE_MODE || "ok";
if (cmd.startsWith("torifune")) {
  logEntry();
  if (mode === "torifune-hang") setInterval(() => {}, 1000);
  else if (mode === "torifune-error") {
    console.error("torifune send rejected");
    process.exitCode = 1;
  } else {
    if (args.includes("--wait")) console.log("reply from participant");
    else console.log("sent: id=msg-1 seq=1");
  }
} else if (
  cmd.startsWith("grok") &&
  args[0] === "agent" &&
  args[1] === "--leader" &&
  args[2] === "stdio"
) {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as {
        id: number;
        method: string;
        params?: { sessionId?: string; prompt?: { text?: string }[] };
      };
      if (msg.method === "initialize") {
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } })}\n`,
        );
      } else if (msg.method === "session/load") {
        process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`);
      } else if (msg.method === "session/prompt") {
        logEntry([...args, msg.params?.sessionId ?? "", msg.params?.prompt?.[0]?.text ?? ""]);
        if (mode === "acp-hang") continue;
        if (mode === "acp-error") {
          process.stdout.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "acp prompt rejected" } })}\n`,
          );
          process.exit(0);
        }
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })}\n`,
        );
        process.exit(0);
      }
    }
  });
} else if (cmd.startsWith("claude") && args[0] === "--bg") {
  // casm open: the test controls what the real CLI would print and how it exits.
  logEntry();
  process.stdout.write(process.env.FAKE_CLAUDE_BG_STDOUT ?? "");
  process.stderr.write(process.env.FAKE_CLAUDE_BG_STDERR ?? "");
  process.exitCode = Number(process.env.FAKE_CLAUDE_BG_EXIT ?? "0");
} else if (cmd.startsWith("claude") && args.includes("--cloud")) {
  // claude-cloud: creation (under script) prints the session lines; -p --cloud <id> acknowledges.
  const cloudMode = process.env.FAKE_CLOUD_MODE || "create";
  if (args.includes("-p")) {
    const message = readFileSync(0, "utf8");
    logEntry([...args, message]);
    if (cloudMode === "send-fail")
      console.log(JSON.stringify({ ok: false, session_id: args[2], error: "archived" }));
    else if (cloudMode === "send-nojson") console.error("Error: Cloud sessions are disabled");
    else
      console.log(
        JSON.stringify({ ok: true, session_id: args[2], url: "https://claude.ai/code/x" }),
      );
    if (cloudMode === "send-nojson") process.exitCode = 1;
  } else {
    logEntry();
    const id = process.env.FAKE_CLOUD_SESSION || "session_01FAKEFAKE";
    const created = (): void => {
      process.stdout.write(
        `\x1b[1mCreated cloud session: casm\x1b[0m\r\nView: https://claude.ai/code/${id}?from=cli&m=0\r\nResume with: claude --teleport ${id}\r\n` +
          (process.env.FAKE_CLOUD_NOT_ON_GITHUB
            ? "Branch main is not on GitHub, so the cloud session starts from its own commit, which the remote has (abc123).\r\n"
            : ""),
      );
    };
    if (cloudMode === "noid") console.log("Something unexpected happened");
    else if (cloudMode === "trust") {
      // The real dialog spaces words with cursor-forward codes, not spaces.
      console.log(
        "Do\x1b[1Cyou\x1b[1Ctrust\x1b[1Cthe\x1b[1Cfiles? 1.\x1b[1CYes,\x1b[1CI\x1b[1Ctrust\x1b[1Cthis\x1b[1Cfolder",
      );
      setInterval(() => {}, 1000);
    } else if (cloudMode === "slow") setTimeout(created, 2000);
    else created();
  }
} else if (cmd.startsWith("claude") && args[0] === "agents") {
  logEntry();
  const agentsMode = process.env.FAKE_AGENTS_MODE;
  if (agentsMode === "hang") setInterval(() => {}, 1000);
  else if (agentsMode === "exit1") process.exitCode = 1;
  else {
    let text = "[]";
    try {
      if (process.env.FAKE_AGENTS_FILE) text = readFileSync(process.env.FAKE_AGENTS_FILE, "utf8");
    } catch {
      // No file yet: the session is not listed.
    }
    process.stdout.write(text);
  }
} else if (args[0] === "queue") {
  logEntry();
  if (mode === "hang" || mode === "queue-hang") setInterval(() => {}, 1000);
  else if (mode === "disconnect") process.kill(process.pid, "SIGTERM");
  else if (mode === "error") {
    console.error("queue rejected");
    process.exitCode = 1;
  }
} else {
  logEntry();
  if (mode === "grandchild") {
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { writeFileSync } from 'node:fs'; process.on('SIGTERM', () => {}); writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);`,
        process.env.FAKE_GRANDCHILD!,
      ],
      { shell: false, stdio: "ignore" },
    );
    child.unref();
    process.on("SIGTERM", () => {});
  }
  const hold = process.env.FAKE_HOLD_FILE;
  if (hold) {
    const deadline = Date.now() + 10000;
    while (existsSync(hold)) {
      if (Date.now() > deadline) throw new Error("fake worker was not released");
      await delay(20);
    }
  }
  if (mode === "hang" || mode === "grandchild") setInterval(() => {}, 1000);
  else
    setTimeout(
      () => {
        if (mode === "error") {
          console.error("x".repeat(2100));
          process.exitCode = 1;
          return;
        }
        if (mode === "malformed") {
          console.log("malformed JSON");
          return;
        }
        if (process.env.FAKE_CLAUDE_STDIN && cmd.startsWith("claude") && args.at(-1) === "--")
          writeFileSync(process.env.FAKE_CLAUDE_STDIN, readFileSync(0));
        if (mode === "stdin-eof") readFileSync(0, "utf8");
        const nativeId = args.includes("--resume")
          ? args[args.indexOf("--resume") + 1]
          : args.includes("--session")
            ? args[args.indexOf("--session") + 1]
            : args.includes("-r")
              ? args[args.indexOf("-r") + 1]
              : args[1] === "resume"
                ? args[2]
                : process.env.FAKE_NATIVE_ID || "native-test";
        const result =
          process.env.FAKE_RESULT_FILE && existsSync(process.env.FAKE_RESULT_FILE)
            ? readFileSync(process.env.FAKE_RESULT_FILE, "utf8")
            : args.at(-1) || "result";
        // A writing worker: leave a file in the working directory, named per turn.
        if (process.env.FAKE_WRITE) writeFileSync(process.env.FAKE_WRITE, `${result}\n`);
        if (cmd.startsWith("opencode")) {
          // JSONL: step_start, optional FAKE_EVENTS lines, then the text part.
          console.log(JSON.stringify({ type: "step_start", sessionID: nativeId, part: {} }));
          for (const event of JSON.parse(process.env.FAKE_EVENTS || "[]") as object[])
            console.log(JSON.stringify(event));
          console.log(
            JSON.stringify({ type: "text", sessionID: nativeId, part: { text: result } }),
          );
        } else if (cmd.startsWith("grok")) {
          console.log(JSON.stringify({ sessionId: nativeId, result, isError: false }));
        } else if (cmd.startsWith("claude")) {
          // stream-json: init, optional FAKE_EVENTS lines, then the result line.
          emitEvent({
            type: "system",
            subtype: "init",
            session_id: nativeId,
            tools: JSON.parse(process.env.FAKE_TOOLS || '["Read"]'),
            ...(process.env.FAKE_MODEL && { model: process.env.FAKE_MODEL }),
          });
          for (const event of JSON.parse(process.env.FAKE_EVENTS || "[]") as object[])
            emitEvent(event);
          // FAKE_RESULT_DELAY_MS: the turn keeps running after its events (live ingest tests).
          setTimeout(
            () => {
              emitEvent({ type: "result", session_id: nativeId, result, is_error: false });
              if (process.env.FAKE_HANG_AFTER) setInterval(() => {}, 1000);
            },
            Number(process.env.FAKE_RESULT_DELAY_MS || "0"),
          );
        } else if (cmd.startsWith("agy")) {
          const convIdx = args.indexOf("--conversation");
          const agyId =
            convIdx >= 0 ? args[convIdx + 1]! : process.env.FAKE_NATIVE_ID || "native-test";
          const pArg = args.find((value) => value.startsWith("-p="));
          const agyText = process.env.FAKE_AGY_RESPONSE ?? (pArg ? pArg.slice(3) : result);
          if (process.env.FAKE_WRITE) writeFileSync(process.env.FAKE_WRITE, `${agyText}\n`);
          emitEvent({
            event: "init",
            conversation_id: agyId,
            init: {
              tools: JSON.parse(process.env.FAKE_TOOLS || '["view_file"]'),
            },
          });
          if (process.env.FAKE_AGY_HANG_AFTER_INIT === "1") {
            setInterval(() => {}, 1000);
            return;
          }
          for (const event of JSON.parse(process.env.FAKE_EVENTS || "[]") as object[])
            emitEvent(event);
          if (process.env.FAKE_AGY_OMIT_RESULT !== "1") {
            emitEvent({
              event: "result",
              result: {
                conversation_id: agyId,
                status: process.env.FAKE_AGY_STATUS || "SUCCESS",
                response: agyText,
                ...(process.env.FAKE_AGY_ERROR ? { error: process.env.FAKE_AGY_ERROR } : {}),
                ...(process.env.FAKE_AGY_DENIED
                  ? { denied_actions: JSON.parse(process.env.FAKE_AGY_DENIED) }
                  : {}),
              },
            });
          }
          if (process.env.FAKE_AGY_EXIT) {
            process.exitCode = Number(process.env.FAKE_AGY_EXIT);
          }
        } else {
          emitEvent({ type: "thread.started", thread_id: nativeId });
          for (const event of JSON.parse(process.env.FAKE_EVENTS || "[]") as object[])
            emitEvent(event);
          emitEvent({ type: "item.completed", item: { type: "agent_message", text: result } });
          emitEvent({
            type: "turn.completed",
            ...(process.env.FAKE_USAGE
              ? { usage: { input_tokens: Number(process.env.FAKE_USAGE) } }
              : {}),
          });
        }
      },
      Number(process.env.FAKE_DELAY_MS || "0"),
    );
}
