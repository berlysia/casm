import { validId } from "../handle.ts";
import type { Adapter } from "./types.ts";

export const claude: Adapter = {
  command: "claude",
  capabilities: {
    supports: { live: false, mailbox: true },
    enabled: { live: false, mailbox: false },
    writeConfined: { linux: { verifiedVersion: null }, darwin: { verifiedVersion: null } },
  },
  argv: ({ prompt, write, nativeId, model }) => [
    "-p",
    "--output-format",
    "json",
    "--permission-mode",
    "dontAsk",
    "--setting-sources",
    "user",
    "--settings",
    JSON.stringify({
      sandbox: { enabled: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false },
    }),
    "--allowedTools",
    write ? "Read,Grep,Glob,Edit,Write,Bash" : "Read,Grep,Glob",
    ...(nativeId === null ? [] : ["--resume", nativeId]),
    ...(model === null ? [] : ["--model", model]),
    // "--" keeps a prompt that starts with "-" from being read as an option.
    "--",
    prompt,
  ],
  parse: (output, exitCode, knownNativeId = null) => {
    const value = JSON.parse(output) as {
      session_id?: string;
      result?: string;
      is_error?: boolean;
    };
    const nativeId =
      typeof value.session_id === "string" && validId(value.session_id)
        ? value.session_id
        : knownNativeId;
    const result = typeof value.result === "string" ? value.result : null;
    const failed = exitCode !== 0 || value.is_error === true || nativeId === null;
    return {
      nativeId,
      result,
      status: failed ? "failed" : "done",
      reason: failed ? result || "Claude CLI failed or session_id missing" : null,
    };
  },
};
