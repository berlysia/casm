import { validId } from "../handle.ts";
import type { Adapter, OutputEvent } from "./types.ts";

export const AGY_READONLY_DENY_RULES = [
  "write_file(*)",
  "command(*)",
  "unsandboxed(*)",
  "run_workflow(*)",
  "invoke_subagent(*)",
  "define_subagent(*)",
  "schedule(*)",
  "call_mcp_tool(*)",
  "delete_knowledge(*)",
  "notebook_edit(*)",
  "notebook_execution(*)",
] as const;

// Tools that only touch the worktree or the agy session (names seen in 1.5.21 and 1.5.25
// stream-json). Every other tool is passed on as `agy:<name>` and taints the turn, so a tool agy
// adds later (browser_*, read_resource, ...) is counted as reading outside until it is listed here.
const AGY_LOCAL_TOOLS = new Set([
  "view_file",
  // agy 1.5.25 lists view_file in init but reports the call as read_file in step_update.
  "read_file",
  "list_dir",
  "find_by_name",
  "grep_search",
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "sed_file",
  "command_status",
  "update_steps",
  "finish",
  "wait",
  "wait_5_seconds",
  "ask_question",
  "list_permissions",
]);

// Maps an agy tool to the names board.ts judges (Bash, WebSearch, WebFetch), as codex.ts does.
export function agyToolUse(name: string, parameters: unknown): OutputEvent["toolUses"][number] {
  if (AGY_LOCAL_TOOLS.has(name)) return { name, input: parameters };
  const input = (parameters ?? {}) as { CommandLine?: unknown };
  if (name === "run_command")
    return {
      name: "Bash",
      input: { command: typeof input.CommandLine === "string" ? input.CommandLine : "" },
    };
  if (name === "search_web") return { name: "WebSearch", input: parameters };
  if (name === "read_url_content") return { name: "WebFetch", input: parameters };
  return { name: `agy:${name}`, input: parameters };
}

// Headless agy auto-denies a read it would ask about (for example .git/HEAD) and then ends the
// turn with no reply. The sandbox already hides what a read-only worker must not see.
export const AGY_READONLY_ALLOW_RULES = ["read_file(*)"] as const;

export const AGY_WRITE_ALLOW_RULES = ["command(*)", "unsandboxed(*)", "write_file(*)"] as const;

type AgyStreamLine = {
  event?: string;
  conversation_id?: unknown;
  init?: {
    conversation_id?: unknown;
    tools?: unknown[];
  };
  step_update?: {
    conversation_id?: unknown;
    step_type?: string;
    state?: string;
    tool_name?: unknown;
    tool_info?: {
      parameters?: unknown;
    };
  };
  result?: {
    conversation_id?: unknown;
    status?: unknown;
    response?: unknown;
    error?: unknown;
    denied_actions?: unknown;
  };
};

function conversationIdOf(line: AgyStreamLine): string | null {
  const candidate =
    line.conversation_id ??
    line.init?.conversation_id ??
    line.step_update?.conversation_id ??
    line.result?.conversation_id;
  return typeof candidate === "string" && validId(candidate) ? candidate : null;
}

function deniedActionLabel(entry: unknown): string {
  if (typeof entry === "string") return entry;
  if (typeof entry === "object" && entry !== null) {
    const record = entry as { action?: unknown; tool?: unknown; display_name?: unknown };
    if (typeof record.action === "string") return record.action;
    if (typeof record.tool === "string") return record.tool;
    if (typeof record.display_name === "string") return record.display_name;
  }
  return JSON.stringify(entry);
}

export const agy: Adapter = {
  command: "agy",
  capabilities: {
    supports: { live: false, mailbox: false },
    enabled: { live: false, mailbox: false },
    // Linux runs both write=false and write=true inside minimal bwrap (bubblewrap 0.9.0);
    // verified empirically with agy 1.5.21 on Linux. darwin write confinement remains unverified.
    writeConfined: {
      linux: { verifiedVersion: "1.5.21" },
      darwin: { verifiedVersion: null },
    },
    efforts: ["low", "medium", "high", "xhigh", "max"],
  },
  instructionsOnFirstTurnOnly: true,
  argv: ({ prompt, write, nativeId, model, effort, instructions }) => {
    const settings = JSON.stringify({
      permissions: write
        ? { allow: [...AGY_WRITE_ALLOW_RULES] }
        : { allow: [...AGY_READONLY_ALLOW_RULES], deny: [...AGY_READONLY_DENY_RULES] },
    });
    // agy has no system-prompt flag; prepend worker instructions on the first turn.
    const body = nativeId === null ? `${instructions}\n\n${prompt}` : prompt;
    return [
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      "--settings",
      settings,
      ...(nativeId === null ? [] : ["--conversation", nativeId]),
      ...(model === null ? [] : ["--model", model]),
      ...(effort == null ? [] : ["--effort", effort]),
      // `-p=` keeps prompts starting with `-` from being parsed as CLI options.
      `-p=${body}`,
    ];
  },
  parse: (output, exitCode, knownNativeId = null) => {
    let nativeId = knownNativeId;
    let resultPayload: NonNullable<AgyStreamLine["result"]> | null = null;
    for (const line of output.split("\n").filter((text) => text.trim() !== "")) {
      const value = JSON.parse(line) as AgyStreamLine;
      nativeId = conversationIdOf(value) ?? nativeId;
      if (value.event === "result" && value.result && typeof value.result === "object") {
        resultPayload = value.result;
      }
    }
    if (resultPayload === null) {
      return {
        nativeId,
        result: null,
        status: "failed",
        reason: "Antigravity CLI output has no result event",
      };
    }
    const deniedActions = Array.isArray(resultPayload.denied_actions)
      ? resultPayload.denied_actions
      : [];
    const denied = deniedActions.length > 0;
    const result =
      typeof resultPayload.response === "string" && resultPayload.response !== ""
        ? resultPayload.response
        : null;
    const errorDetail =
      typeof resultPayload.error === "string" && resultPayload.error.trim() !== ""
        ? resultPayload.error.trim()
        : null;
    const failed =
      exitCode !== 0 || resultPayload.status !== "SUCCESS" || nativeId === null || denied;
    let reason: string | null = null;
    if (failed) {
      if (denied) {
        reason = `Antigravity CLI denied actions: ${deniedActions.map(deniedActionLabel).join(", ")}`;
      } else if (errorDetail !== null) {
        reason = errorDetail;
      } else if (resultPayload.status !== "SUCCESS") {
        reason = `Antigravity CLI finished with status ${String(resultPayload.status ?? "unknown")}`;
      } else if (nativeId === null) {
        reason = "Antigravity CLI conversation_id missing or invalid";
      } else {
        reason = `Antigravity CLI failed (exit ${exitCode ?? "null"})`;
      }
    }
    return {
      nativeId,
      result,
      status: failed ? "failed" : "done",
      reason,
    };
  },
  events: (line) => {
    const value = JSON.parse(line) as AgyStreamLine;
    const event: OutputEvent = {
      nativeId: conversationIdOf(value),
      tools:
        value.event === "init" && Array.isArray(value.init?.tools)
          ? value.init.tools.filter((tool): tool is string => typeof tool === "string")
          : null,
      toolUses: [],
      texts: [],
    };
    if (
      value.event === "step_update" &&
      value.step_update?.step_type === "tool" &&
      value.step_update.state === "ACTIVE" &&
      typeof value.step_update.tool_name === "string"
    ) {
      event.toolUses.push(
        agyToolUse(value.step_update.tool_name, value.step_update.tool_info?.parameters ?? null),
      );
    }
    if (
      value.event === "result" &&
      typeof value.result?.response === "string" &&
      value.result.response !== ""
    ) {
      event.texts.push(value.result.response);
    }
    return event;
  },
};
