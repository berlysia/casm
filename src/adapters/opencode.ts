import { validId } from "../handle.ts";
import type { Adapter, OutputEvent } from "./types.ts";

// OpenCode Go workers only (free models and Sarashina stay on dotfiles' `delegation offload`, whose
// agents deny bash and the web). opencode has no sandbox of its own, so a writing worker runs inside
// bwrap / sandbox-exec (src/sandbox.ts) and a read-only worker gets an agent without bash or edits.
// Every run is --standalone, as in `delegation offload`, so no resident server takes the turn.
export const OPENCODE_MODEL_PREFIX = "opencode-go/";
export const WORKER_AGENT = "casm-worker";
export const READER_AGENT = "casm-reader";

// opencode tool names, mapped to the names board.taints() knows (shared with claude workers).
const TOOL_NAMES: Record<string, string> = {
  webfetch: "WebFetch",
  websearch: "WebSearch",
  codesearch: "WebSearch",
  bash: "Bash",
};

type Line = {
  type?: string;
  sessionID?: string;
  error?: unknown;
  part?: {
    sessionID?: string;
    text?: string;
    tool?: string;
    state?: { status?: string; input?: unknown };
  };
};
function sessionOf(value: Line): string | null {
  const id = value.sessionID ?? value.part?.sessionID;
  return typeof id === "string" && validId(id) ? id : null;
}
function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null) {
    const record = error as { message?: unknown; data?: { message?: unknown } };
    if (typeof record.data?.message === "string") return record.data.message;
    if (typeof record.message === "string") return record.message;
  }
  return JSON.stringify(error);
}

export const opencode: Adapter = {
  command: "opencode",
  capabilities: {
    supports: { live: true, mailbox: true },
    enabled: { live: true, mailbox: true },
    // Every write goes through the OS sandbox around the opencode process, so the boundary is bwrap's
    // (checked 2026-11-30 with a shell under the same bwrapArgs, bubblewrap 0.9.0: docs/workers.md). The
    // version pins the argv and JSON shape (v2.2.5 sources, dotfiles' mise pin). macOS (sandbox-exec)
    // stays unlisted until it is checked on a Mac.
    writeConfined: {
      linux: { verifiedVersion: "opencode v2.2.5" },
      darwin: { verifiedVersion: null },
    },
    efforts: [],
  },
  instructionsOnFirstTurnOnly: true,
  argv: ({ prompt, write, nativeId, model, instructions, files = [] }) => [
    "run",
    // Without --standalone, `run` hands the turn to a resident `opencode serve` started with the
    // user's environment: casm's config (and its agents) would be unknown there, and the tools would
    // run in that server, outside the sandbox. --standalone starts a private server per run.
    "--standalone",
    "--format",
    "json",
    "--agent",
    write ? WORKER_AGENT : READER_AGENT,
    // --auto approves what the agent's permissions do not deny; the denies stay in force.
    "--auto",
    ...(model === null ? [] : ["-m", model]),
    ...(nativeId === null ? [] : ["--session", nativeId]),
    ...files.flatMap((path) => ["-f", path]),
    "--",
    // opencode has no system-prompt flag; the role text leads the first turn's message.
    nativeId === null ? `${instructions}\n\n${prompt}` : prompt,
  ],
  parse: (output, exitCode, knownNativeId = null) => {
    let nativeId = knownNativeId;
    const texts: string[] = [];
    let reason: string | null = null;
    for (const line of output.split("\n").filter((text) => text.trim() !== "")) {
      const value = JSON.parse(line) as Line;
      nativeId = sessionOf(value) ?? nativeId;
      if (value.type === "text" && typeof value.part?.text === "string")
        texts.push(value.part.text);
      if (value.type === "error") reason = errorText(value.error ?? value);
    }
    const result = texts.length === 0 ? null : texts.join("\n\n");
    const failed = exitCode !== 0 || reason !== null || nativeId === null;
    return {
      nativeId,
      result,
      status: failed ? "failed" : "done",
      reason: failed ? reason || "OpenCode CLI failed or sessionID missing" : null,
    };
  },
  events: (line) => {
    const value = JSON.parse(line) as Line;
    const event: OutputEvent = {
      nativeId: sessionOf(value),
      tools: null,
      toolUses: [],
      texts: [],
    };
    const part = value.part;
    if (value.type === "tool_use" && typeof part?.tool === "string")
      event.toolUses.push({
        name: TOOL_NAMES[part.tool] ?? part.tool,
        input: part.state?.input ?? null,
      });
    if (value.type === "text" && typeof part?.text === "string") event.texts.push(part.text);
    return event;
  },
};
