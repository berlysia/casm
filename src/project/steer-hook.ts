// PostToolUse hook for Claude and Codex workers in a casm project (see steer.ts). It claims the
// thread's inbox by renaming it, so the hub and a second hook run never hand the same text twice,
// and prints it as additional context for the running turn. Any failure prints nothing: the
// message then reaches the thread on its next wake.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

const inbox = process.argv[2];
if (inbox !== undefined) {
  const claimed = `${inbox}.${randomUUID()}.claimed`;
  try {
    renameSync(inbox, claimed);
    const { text } = JSON.parse(readFileSync(claimed, "utf8")) as { text: string };
    writeFileSync(
      1,
      JSON.stringify({
        hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: text },
      }),
    );
  } catch {
    // Not there (claimed or taken back) or unreadable: nothing to add.
  }
}
