import { validId } from "../handle.ts";
import type { Adapter, OutputEvent } from "./types.ts";

export const claude: Adapter = {
  command: "claude",
  capabilities: {
    supports: { live: false, mailbox: true },
    enabled: { live: false, mailbox: true },
    // macOS 2.1.332 verified with --restricted + sandbox (--setting-sources user / --safe-mode
    // inherited user workspace allowlists and leaked writes). Linux 2.1.332 verified with the same
    // argv under bubblewrap (Ubuntu 24.04, 2026-11-30): see docs/workers.md.
    writeConfined: {
      linux: { verifiedVersion: "2.1.332 (Claude Code)" },
      darwin: { verifiedVersion: "2.1.332 (Claude Code)" },
    },
    efforts: ["low", "medium", "high", "xhigh", "max"],
  },
  argv: ({
    prompt,
    write,
    nativeId,
    model,
    effort,
    instructions,
    steerHook = null,
    inputDirectory,
  }) => [
    "-p",
    // stream-json shows tool_use while the worker runs; the final "result" line keeps the json fields.
    "--output-format",
    "stream-json",
    "--verbose",
    "--restricted",
    "--strict-mcp-config",
    "--permission-mode",
    "dontAsk",
    "--settings",
    JSON.stringify({
      sandbox: { enabled: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false },
      // --restricted ignores settings files but keeps --settings, hooks included.
      ...(steerHook === null
        ? {}
        : {
            hooks: {
              PostToolUse: [{ hooks: [{ type: "command", command: steerHook, timeout: 10 }] }],
            },
          }),
    }),
    "--tools",
    write ? "Read,Grep,Glob,Edit,Write,Bash" : "Read,Grep,Glob",
    "--allowedTools",
    write ? "Read,Grep,Glob,Edit(./**),Write(./**),Bash" : "Read,Grep,Glob",
    ...(inputDirectory ? ["--add-dir", inputDirectory] : []),
    "--append-system-prompt",
    instructions,
    ...(nativeId === null ? [] : ["--resume", nativeId]),
    ...(model === null ? [] : ["--model", model]),
    ...(effort == null ? [] : ["--effort", effort]),
    // "--" keeps a prompt that starts with "-" from being read as an option.
    "--",
    prompt,
  ],
  parse: (output, exitCode, knownNativeId = null) => {
    let value: ResultLine | null = null;
    let usage: { contextTokens: number } | null = null;
    let model: string | null = null;
    for (const line of output.split("\n").filter((text) => text.trim() !== "")) {
      const event = JSON.parse(line) as ResultLine & StreamLine;
      if (event.type === "result") value = event;
      // The init line names the model the session runs, resolved from an alias or the default.
      if (event.type === "system" && event.subtype === "init" && typeof event.model === "string")
        model = event.model || model;
      // The context the next call starts from is the last assistant call's whole input.
      const used = event.type === "assistant" ? event.message?.usage : undefined;
      if (used !== undefined && typeof used.input_tokens === "number")
        usage = {
          contextTokens:
            used.input_tokens +
            (used.cache_read_input_tokens ?? 0) +
            (used.cache_creation_input_tokens ?? 0),
        };
    }
    if (value === null)
      return {
        nativeId: knownNativeId,
        result: null,
        status: "failed",
        reason: "Claude CLI output has no result event",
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
      ...(usage === null ? {} : { usage }),
      ...(model === null ? {} : { model }),
    };
  },
  events: (line) => {
    const value = JSON.parse(line) as StreamLine;
    const event: OutputEvent = { nativeId: null, tools: null, toolUses: [], texts: [] };
    if (value.type === "system" && value.subtype === "init") {
      if (typeof value.session_id === "string" && validId(value.session_id))
        event.nativeId = value.session_id;
      if (Array.isArray(value.tools))
        event.tools = value.tools.filter((tool): tool is string => typeof tool === "string");
    }
    if (value.type === "assistant" && Array.isArray(value.message?.content))
      for (const block of value.message.content) {
        if (block?.type === "tool_use" && typeof block.name === "string")
          event.toolUses.push({
            name: block.name,
            input: block.input,
            ...(typeof block.id === "string" && { id: block.id }),
          });
        if (block?.type === "text" && typeof block.text === "string") event.texts.push(block.text);
      }
    if (value.type === "user" && Array.isArray(value.message?.content))
      for (const block of value.message.content)
        if (block?.type === "tool_result" && typeof block.tool_use_id === "string")
          (event.toolResults ??= []).push({
            id: block.tool_use_id,
            error: block.is_error === true,
          });
    return event;
  },
};
type ResultLine = { type?: string; session_id?: string; result?: string; is_error?: boolean };
type StreamLine = {
  type?: string;
  subtype?: string;
  session_id?: string;
  model?: unknown;
  tools?: unknown[];
  message?: {
    content?: {
      type?: string;
      id?: string;
      name?: string;
      input?: unknown;
      text?: string;
      tool_use_id?: string;
      is_error?: boolean;
    }[];
    usage?: {
      input_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    };
  };
};
