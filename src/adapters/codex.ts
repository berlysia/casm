import { validId } from "../handle.ts";
import type { Adapter, OutputEvent } from "./types.ts";

type Event = {
  type?: string;
  thread_id?: string;
  item?: { type?: string; text?: string };
  error?: { message?: string };
  message?: string;
  usage?: { input_tokens?: number };
};
export const codex: Adapter = {
  command: "codex",
  capabilities: {
    supports: { live: true, mailbox: true },
    enabled: { live: true, mailbox: true },
    // Linux (0.166.0, then 0.172.0 via `codex sandbox -P :workspace`) and macOS (0.167.1) (README).
    writeConfined: {
      linux: { verifiedVersion: "codex-cli 0.172.0" },
      darwin: { verifiedVersion: "codex-cli 0.167.1" },
    },
    efforts: ["low", "medium", "high", "xhigh", "max"],
  },
  argv: ({ prompt, write, nativeId, model, effort }) => {
    const mode = write ? "workspace-write" : "read-only";
    return [
      "exec",
      ...(nativeId === null
        ? ["--json", "--ignore-rules", "-s", mode]
        : ["resume", nativeId, "--json", "--ignore-rules", "-c", `sandbox_mode="${mode}"`]),
      ...(model === null ? [] : ["-m", model]),
      ...(effort == null ? [] : ["-c", `model_reasoning_effort=${effort}`]),
      // "--" keeps a prompt that starts with "-" from being read as an option.
      "--",
      prompt,
    ];
  },
  parse: (output, exitCode, knownNativeId = null) => {
    let nativeId: string | null = knownNativeId;
    let result: string | null = null;
    let reason: string | null = null;
    let usage: { contextTokens: number } | null = null;
    for (const line of output.split("\n").filter((value) => value.trim() !== "")) {
      const event = JSON.parse(line) as Event;
      // input_tokens of turn.completed counts the turn's input (cached included); casm project
      // reads it as the context size, which may overstate it and so compacts early, not late.
      if (event.type === "turn.completed" && typeof event.usage?.input_tokens === "number")
        usage = { contextTokens: event.usage.input_tokens };
      if (
        event.type === "thread.started" &&
        typeof event.thread_id === "string" &&
        validId(event.thread_id)
      )
        nativeId = event.thread_id;
      if (
        event.type === "item.completed" &&
        event.item?.type === "agent_message" &&
        typeof event.item.text === "string"
      )
        result = event.item.text;
      if (event.type === "turn.failed")
        reason = event.error?.message || event.message || "turn.failed";
    }
    const failed = exitCode !== 0 || reason !== null || nativeId === null;
    return {
      nativeId,
      result,
      status: failed ? "failed" : "done",
      reason: failed ? reason || "Codex CLI failed or thread_id missing" : null,
      ...(usage === null ? {} : { usage }),
    };
  },
  events: (line) => {
    const value = JSON.parse(line) as Event;
    const event: OutputEvent = { nativeId: null, tools: null, toolUses: [], texts: [] };
    if (
      value.type === "thread.started" &&
      typeof value.thread_id === "string" &&
      validId(value.thread_id)
    )
      event.nativeId = value.thread_id;
    if (
      value.type === "item.completed" &&
      value.item?.type === "agent_message" &&
      typeof value.item.text === "string"
    )
      event.texts.push(value.item.text);
    return event;
  },
};
