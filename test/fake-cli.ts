#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log(process.env.FAKE_VERSION || "1.0.1");
  process.exit(0);
}
if (process.env.FAKE_LOG)
  appendFileSync(
    process.env.FAKE_LOG,
    `${JSON.stringify({ command: basename(process.argv[1]!), args, self: process.env.CASM_SELF, parent: process.env.CASM_PARENT, depth: process.env.CASM_DEPTH, cwd: process.cwd(), pid: process.pid, board: { AGENT_BOARD: process.env.AGENT_BOARD, CASM_BOARD: process.env.CASM_BOARD, CASM_BOARD_ACCESS: process.env.CASM_BOARD_ACCESS }, codexHome: process.env.CODEX_HOME, configHome: process.env.XDG_CONFIG_HOME, disableClaude: process.env.OPENCODE_DISABLE_CLAUDE_CODE, secret: process.env.FAKE_API_TOKEN })}\n`,
  );
const mode = process.env.FAKE_MODE || "ok";
if (args[0] === "queue") {
  if (mode === "hang" || mode === "queue-hang") setInterval(() => {}, 1000);
  else if (mode === "disconnect") process.kill(process.pid, "SIGTERM");
  else if (mode === "error") {
    console.error("queue rejected");
    process.exitCode = 1;
  }
} else {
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
        if (mode === "stdin-eof") readFileSync(0, "utf8");
        const nativeId = args.includes("--resume")
          ? args[args.indexOf("--resume") + 1]
          : args.includes("--session")
            ? args[args.indexOf("--session") + 1]
            : args[1] === "resume"
              ? args[2]
              : process.env.FAKE_NATIVE_ID || "native-test";
        const result = args.at(-1) || "result";
        // A writing worker: leave a file in the working directory, named per turn.
        if (process.env.FAKE_WRITE) writeFileSync(process.env.FAKE_WRITE, `${result}\n`);
        if (basename(process.argv[1]!).startsWith("opencode")) {
          // JSONL: step_start, optional FAKE_EVENTS lines, then the text part.
          console.log(JSON.stringify({ type: "step_start", sessionID: nativeId, part: {} }));
          for (const event of JSON.parse(process.env.FAKE_EVENTS || "[]") as object[])
            console.log(JSON.stringify(event));
          console.log(
            JSON.stringify({ type: "text", sessionID: nativeId, part: { text: result } }),
          );
        } else if (basename(process.argv[1]!).startsWith("claude")) {
          // stream-json: init, optional FAKE_EVENTS lines, then the result line.
          console.log(
            JSON.stringify({
              type: "system",
              subtype: "init",
              session_id: nativeId,
              tools: JSON.parse(process.env.FAKE_TOOLS || '["Read"]'),
            }),
          );
          for (const event of JSON.parse(process.env.FAKE_EVENTS || "[]") as object[])
            console.log(JSON.stringify(event));
          console.log(
            JSON.stringify({ type: "result", session_id: nativeId, result, is_error: false }),
          );
          if (process.env.FAKE_HANG_AFTER) setInterval(() => {}, 1000);
        } else {
          console.log(JSON.stringify({ type: "thread.started", thread_id: nativeId }));
          console.log(
            JSON.stringify({
              type: "item.completed",
              item: { type: "agent_message", text: result },
            }),
          );
          console.log(JSON.stringify({ type: "turn.completed" }));
        }
      },
      Number(process.env.FAKE_DELAY_MS || "0"),
    );
}
