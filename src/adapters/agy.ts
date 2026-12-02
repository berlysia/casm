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
  argv: ({ prompt, write, nativeId, model, effort, instructions }) => {
    const settings = JSON.stringify({
      permissions: write
        ? { allow: [...AGY_WRITE_ALLOW_RULES] }
        : { deny: [...AGY_READONLY_DENY_RULES] },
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
      event.toolUses.push({
        name: value.step_update.tool_name,
        input: value.step_update.tool_info?.parameters ?? null,
      });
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
