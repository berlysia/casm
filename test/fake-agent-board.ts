#!/usr/bin/env node
// Fake agent-board for casm tests: logs argv, AGENT_BOARD and cwd, and answers id/digest/relay.
import { appendFileSync } from "node:fs";
const [command, ...args] = process.argv.slice(2);
if (process.env.FAKE_BOARD_LOG)
  appendFileSync(
    process.env.FAKE_BOARD_LOG,
    `${JSON.stringify({ command, args, board: process.env.AGENT_BOARD, cwd: process.cwd() })}\n`,
  );
const failExclude =
  process.env.FAKE_DIGEST_FAIL_WITH_EXCLUDE === "1" &&
  command === "digest" &&
  args.some((arg) => arg.startsWith("--exclude-writer="));
const rejectAll =
  process.env.FAKE_DIGEST_REJECT_ALL === "1" && command === "digest" && args.includes("--all");
if (rejectAll || failExclude || (process.env.FAKE_BOARD_FAIL || "").split(",").includes(command!)) {
  console.error(`fake ${command} failed`);
  process.exitCode = 1;
} else if (command === "id") console.log(process.env.FAKE_BOARD_ID || "b-default");
else if (command === "digest")
  console.log(
    process.env.FAKE_DIGEST ||
      JSON.stringify({
        board: process.env.AGENT_BOARD,
        callerTainted: false,
        entries: [],
        withheld: 0,
      }),
  );
else if (command === "relay") console.log("entry-id");
else {
  console.error(`unknown command ${command}`);
  process.exitCode = 1;
}
