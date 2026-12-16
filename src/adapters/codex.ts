import { validId } from "../handle.ts";
import type { Adapter, OutputEvent } from "./types.ts";

type Event = {
  type?: string;
  thread_id?: string;
  item?: {
    id?: string;
    type?: string;
    status?: string;
    exit_code?: unknown;
    text?: string;
    command?: unknown;
    query?: unknown;
    action?: unknown;
    server?: unknown;
    tool?: unknown;
    arguments?: unknown;
  };
  error?: { message?: string };
  message?: string;
};
export const codex: Adapter = {
  command: "codex",
  capabilities: {
    supports: { live: true, mailbox: true },
    enabled: { live: true, mailbox: true },
    // Linux (0.166.0, then 0.172.0 via `codex sandbox -P :workspace`) and macOS (0.167.1) (docs/workers.md).
    writeConfined: {
      linux: { verifiedVersion: "codex-cli 0.172.0" },
      darwin: { verifiedVersion: "codex-cli 0.167.1" },
    },
    efforts: ["low", "medium", "high", "xhigh", "max"],
  },
  argv: ({ prompt, write, nativeId, model, effort, steerHook = null, images = [] }) => {
    const mode = write ? "workspace-write" : "read-only";
    return [
      "exec",
      ...(nativeId === null
        ? ["--json", "--ignore-rules", "-s", mode]
        : ["resume", nativeId, "--json", "--ignore-rules", "-c", `sandbox_mode="${mode}"`]),
      // Commands get no network, so the only ways out are items casm can see (web_search,
      // mcp_tool_call); taint is judged from those instead of marking every codex turn.
      "-c",
      "sandbox_workspace_write.network_access=false",
      // The hook is casm's own (steer.ts); trust is recorded per user, so casm's CODEX_HOME has none.
      ...(steerHook === null
        ? []
        : [
            "--dangerously-bypass-hook-trust",
            "-c",
            `hooks.PostToolUse=[{hooks=[{type="command",command=${JSON.stringify(steerHook)},timeout=10}]}]`,
          ]),
      ...(model === null ? [] : ["-m", model]),
      ...(effort == null ? [] : ["-c", `model_reasoning_effort=${effort}`]),
      // "--" keeps a prompt that starts with "-" from being read as an option.
      ...images.flatMap((path) => ["-i", path]),
      "--",
      prompt,
    ];
  },
  parse: (output, exitCode, knownNativeId = null) => {
    let nativeId: string | null = knownNativeId;
    let result: string | null = null;
    let reason: string | null = null;
    for (const line of output.split("\n").filter((value) => value.trim() !== "")) {
      const event = JSON.parse(line) as Event;
      // turn.completed's input_tokens is not the context size: on a real machine (2026-12-06) it
      // summed every model call of the session, resumes included (a one-call turn added exactly
      // that call's input). So codex reports no usage and casm project compacts it by turn count.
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
    if ((value.type === "item.started" || value.type === "item.completed") && value.item) {
      const id = typeof value.item.id === "string" ? value.item.id : undefined;
      const uses = toolUses(value.item);
      event.toolUses.push(...uses.map((use) => (id === undefined ? use : { ...use, id })));
      if (value.type === "item.completed" && id !== undefined && uses.length)
        event.toolResults = [
          {
            id,
            error:
              value.item.status === "failed" ||
              (typeof value.item.exit_code === "number" && value.item.exit_code !== 0),
          },
        ];
    }
    return event;
  },
};

// Items that are only the agent talking or editing its worktree.
const QUIET_ITEMS = new Set(["agent_message", "reasoning", "file_change", "todo_list", "error"]);
// `bash -lc '<script>'` as codex reports a command: the script is what runs.
function unwrapShell(command: string): string {
  const match = /^(?:\S*\/)?(?:ba|z)?sh\s+-l?c\s+([\s\S]*)$/.exec(command.trim());
  if (match === null) return command;
  const body = match[1]!.trim();
  const quoted = /^(['"])([\s\S]*)\1$/.exec(body);
  return quoted === null ? body : quoted[2]!;
}
// Maps a codex item to the tool names board.ts judges (Bash, WebSearch, mcp__*). An item type
// casm does not know is passed on as is, and taints, so a new way out is not missed.
function toolUses(item: NonNullable<Event["item"]>): OutputEvent["toolUses"] {
  const type = item.type ?? "";
  if (QUIET_ITEMS.has(type)) return [];
  if (type === "command_execution") {
    const command = Array.isArray(item.command)
      ? item.command.filter((part) => typeof part === "string").join(" ")
      : typeof item.command === "string"
        ? item.command
        : "";
    return [{ name: "Bash", input: { command: unwrapShell(command) } }];
  }
  if (type === "web_search") {
    // codex 0.172: action is { type: "search", query } or { type: "open_page", url }.
    const action = (item.action ?? {}) as { type?: unknown; query?: unknown; url?: unknown };
    if (action.type === "open_page") return [{ name: "WebFetch", input: { url: action.url } }];
    return [{ name: "WebSearch", input: { query: item.query ?? action.query } }];
  }
  if (type === "mcp_tool_call")
    return [{ name: `mcp__${String(item.server)}__${String(item.tool)}`, input: item.arguments }];
  return [{ name: `codex:${type}`, input: null }];
}
