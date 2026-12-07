import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { refreshRecord } from "../../run.ts";
import { isMissing, readRecord } from "../../state.ts";
import { PREFIX, sanitize, splitLines } from "../protocol.ts";
import { threadView } from "../thread.ts";

type LiveStep = {
  id: string;
  kind: "tool" | "thinking" | "status";
  label: string;
  detail: string | null;
  state: "running" | "done";
};
type LiveOutput = { steps: LiveStep[]; text: string; truncated: boolean };
export type LiveSnapshot = LiveOutput & {
  running: boolean;
  agent: string | null;
  startedAt: string | null;
  lastOutputAt: string | null;
};

const STEP_LIMIT = 200;
const TEXT_LIMIT = 64 * 1024;
const OUTPUT_LIMIT = 256 * 1024;
const empty: LiveOutput = { steps: [], text: "", truncated: false };

type Json = Record<string, unknown>;
function object(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : undefined;
}
function json(line: string): Json | undefined {
  try {
    return object(JSON.parse(line));
  } catch {
    return undefined;
  }
}
function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
function id(value: unknown, fallback: string): string {
  return typeof value === "number" ? String(value) : (string(value) ?? fallback);
}
function preview(value: string): string {
  // Slice before counting code points so a large tool parameter stays cheap to summarize.
  const clean = sanitize(value, true).replace(/\s+/g, " ").trim();
  return Array.from(clean.slice(0, 240)).slice(0, 120).join("");
}
function summarize(value: unknown): string | null {
  const fields = object(value);
  const detail =
    fields?.command ??
    fields?.file_path ??
    fields?.path ??
    fields?.Path ??
    fields?.query ??
    fields?.url ??
    value;
  if (detail == null) return null;
  try {
    const text =
      Array.isArray(detail) && detail.every((part) => typeof part === "string")
        ? detail.join(" ")
        : (string(detail) ?? JSON.stringify(detail));
    return preview(text) || null;
  } catch {
    return null;
  }
}

function visibleText(raw: string): string {
  const lines = splitLines(raw).map((line) => sanitize(line, true));
  const visible: string[] = [];
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith(PREFIX)) {
      const event = json(trimmed.slice(PREFIX.length));
      if ((event?.kind === "reply" || event?.kind === "post") && typeof event.text === "string") {
        // An extracted payload can itself quote protocol lines.
        for (const part of splitLines(event.text)) {
          const clean = sanitize(part, true);
          if (!clean.trimStart().startsWith("@casm")) visible.push(clean);
        }
      }
    } else if (
      trimmed.startsWith("@casm") ||
      (index === lines.length - 1 && trimmed.startsWith("@") && "@casm".startsWith(trimmed))
    ) {
      continue;
    } else {
      visible.push(line);
    }
  }
  return visible.join("\n");
}

export function parseLiveOutput(agent: string, raw: string): LiveOutput {
  const steps = new Map<string, LiveStep>();
  const texts = new Map<string, { group: string; value: string }>();
  const agyThoughts = new Map<string, string>();
  const claudePartial = new Map<number, { id: string; kind: "text" | "thinking"; text: string }>();
  let claudeGroup: string | undefined;

  function textPart(key: string, value: string, group = key): void {
    texts.set(key, { group, value });
  }

  function step(
    key: string,
    kind: LiveStep["kind"],
    label: string,
    detail: string | null,
    state: LiveStep["state"],
  ): void {
    const previous = steps.get(key);
    steps.set(key, {
      id: key,
      kind,
      label: preview(label),
      detail: detail ?? previous?.detail ?? null,
      state,
    });
  }

  function agy(event: Json, key: string): void {
    if (event.event === "result") {
      const response = string(object(event.result)?.response);
      if (response !== undefined) {
        texts.clear();
        textPart(key, response);
      }
      return;
    }
    const update = object(event.step_update);
    if (event.event !== "step_update" || update === undefined) return;
    const stepId = id(update.step_id ?? update.step_index, key);
    const state = update.state === "ACTIVE" ? "running" : "done";
    const text = string(update.text_delta) ?? string(update.text);
    if (update.step_type === "agent_response" && text !== undefined) {
      const responseId = id(update.step_id ?? update.step_index, "response");
      textPart(responseId, (texts.get(responseId)?.value ?? "") + text);
    } else if (update.step_type === "thinking" || update.step_type === "thought") {
      const thought =
        typeof update.text_delta === "string"
          ? (agyThoughts.get(stepId) ?? "") + update.text_delta
          : (text ?? string(update.thinking));
      if (thought !== undefined) agyThoughts.set(stepId, thought);
      step(stepId, "thinking", "Thinking", summarize(thought), state);
    } else if (update.step_type === "tool") {
      const label = string(update.tool_name) ?? steps.get(stepId)?.label ?? "Tool";
      step(stepId, "tool", label, summarize(object(update.tool_info)?.parameters), state);
    }
  }

  function claude(event: Json, key: string): void {
    if (event.type === "stream_event") {
      const partial = object(event.event);
      if (partial?.type === "message_start") {
        claudeGroup = key;
        claudePartial.clear();
      }
      if (typeof partial?.index !== "number") return;
      const previous = claudePartial.get(partial.index);
      if (partial.type === "content_block_stop") {
        const thinking = previous === undefined ? undefined : steps.get(previous.id);
        if (thinking !== undefined) thinking.state = "done";
      }
      if (partial.type !== "content_block_delta") return;
      const delta = object(partial.delta);
      const kind = delta?.type === "text_delta" ? "text" : "thinking";
      if (delta?.type !== "text_delta" && delta?.type !== "thinking_delta") return;
      const chunk = string(delta[kind]);
      if (chunk === undefined) return;
      const block = {
        id: previous?.id ?? key,
        kind,
        text: (previous?.text ?? "") + chunk,
      } as const;
      claudePartial.set(partial.index, block);
      claudeGroup ??= key;
      if (kind === "text") textPart(block.id, block.text, claudeGroup);
      else step(block.id, "thinking", "Thinking", summarize(block.text), "running");
      return;
    }
    const content = object(event.message)?.content;
    if (!Array.isArray(content)) return;
    for (const [index, rawBlock] of content.entries()) {
      const block = object(rawBlock);
      if (event.type === "assistant") {
        const blockId = `${key}:${index}`;
        if (block?.type === "text" || block?.type === "thinking") {
          const body = string(block[block.type]);
          const matching = (partial: { kind: string; text: string }): boolean =>
            partial.kind === block.type && (body ?? "").startsWith(partial.text);
          const atIndex = claudePartial.get(index);
          const match =
            atIndex && matching(atIndex)
              ? ([index, atIndex] as const)
              : Array.from(claudePartial).find(([, partial]) => matching(partial));
          if (match !== undefined) claudePartial.delete(match[0]);
          const mergedId = match?.[1].id ?? blockId;
          if (block.type === "text" && body !== undefined)
            textPart(mergedId, body, match === undefined ? key : claudeGroup);
          else if (block.type === "thinking")
            step(mergedId, "thinking", "Thinking", summarize(body), "done");
        } else if (block?.type === "tool_use" && typeof block.name === "string") {
          step(id(block.id, blockId), "tool", block.name, summarize(block.input), "running");
        }
      } else if (event.type === "user" && block?.type === "tool_result") {
        const toolId = string(block.tool_use_id);
        const tool =
          toolId === undefined
            ? Array.from(steps.values()).findLast(
                (candidate) => candidate.kind === "tool" && candidate.state === "running",
              )
            : steps.get(toolId);
        if (tool?.kind === "tool") tool.state = "done";
      }
    }
  }

  function codex(event: Json, key: string): void {
    const item = object(event.item);
    if (
      item === undefined ||
      (event.type !== "item.started" &&
        event.type !== "item.updated" &&
        event.type !== "item.completed")
    )
      return;
    const itemId = id(item.id, key);
    const state = event.type === "item.completed" ? "done" : "running";
    switch (item.type) {
      case "agent_message":
        if (typeof item.text === "string") textPart(itemId, item.text);
        break;
      case "reasoning":
        step(itemId, "thinking", "Thinking", summarize(item.text), state);
        break;
      case "command_execution":
        step(itemId, "tool", "Shell", summarize(item.command), state);
        break;
      case "file_change": {
        const paths = Array.isArray(item.changes)
          ? item.changes.map((change: unknown) => string(object(change)?.path)).filter(Boolean)
          : [];
        step(itemId, "tool", "File changes", summarize(paths.join(", ")), state);
        break;
      }
      case "web_search":
        step(itemId, "tool", "Web search", summarize(item.query || item.action), state);
        break;
      case "mcp_tool_call": {
        const name = [string(item.server), string(item.tool)].filter(Boolean).join("/");
        step(
          itemId,
          "tool",
          name || steps.get(itemId)?.label || "MCP tool",
          summarize(item.arguments),
          state,
        );
        break;
      }
    }
  }

  function opencode(event: Json, key: string): void {
    const part = object(event.part);
    if (event.type === "text" && typeof part?.text === "string")
      textPart(id(part.id, key), part.text);
    if (event.type === "tool_use" && typeof part?.tool === "string") {
      const state = object(part.state);
      const active = state?.status === "pending" || state?.status === "running";
      step(
        id(part.callID ?? part.id, key),
        "tool",
        part.tool,
        summarize(state?.input),
        active ? "running" : "done",
      );
    }
  }

  const lines = raw.split("\n");
  // A complete JSON value is usable even when its final newline has yet to arrive.
  for (const [index, line] of lines.entries()) {
    const event = json(line);
    if (event === undefined) continue;
    const key = `line:${index}`;
    switch (agent) {
      case "agy":
        agy(event, key);
        break;
      case "claude":
        claude(event, key);
        break;
      case "codex":
        codex(event, key);
        break;
      case "opencode":
        opencode(event, key);
        break;
    }
  }
  const groups = new Map<string, string>();
  for (const { group, value } of texts.values())
    groups.set(group, (groups.get(group) ?? "") + value);
  const text = Array.from(groups.values(), visibleText).filter(Boolean).join("\n\n");
  const bytes = Buffer.from(text);
  let start = Math.max(0, bytes.length - TEXT_LIMIT);
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start += 1;
  return {
    text: start > 0 ? bytes.toString("utf8", start) : text,
    steps: Array.from(steps.values()).slice(-STEP_LIMIT),
    truncated: start > 0 || steps.size > STEP_LIMIT,
  };
}

type OutputFile = { key: string; output: LiveOutput };
const noOutput: OutputFile = { key: "", output: empty };

function readOutput(path: string, agent: string, previous: OutputFile): OutputFile {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile() || (stat.mode & 0o077n) !== 0n) return noOutput;
      const key = JSON.stringify([path, agent, stat.ino, stat.size, stat.mtimeNs].map(String));
      if (key === previous.key) return previous;
      const truncated = stat.size > BigInt(OUTPUT_LIMIT);
      const length = truncated ? OUTPUT_LIMIT : Number(stat.size);
      const start = stat.size - BigInt(length);
      const buffer = Buffer.alloc(length);
      let read = 0;
      while (read < length) {
        const count = readSync(fd, buffer, read, length - read, start + BigInt(read));
        if (count === 0) break;
        read += count;
      }
      let offset = 0;
      if (truncated) {
        const preceding = Buffer.alloc(1);
        if (readSync(fd, preceding, 0, 1, start - 1n) !== 1 || preceding[0] !== 10) {
          const newline = buffer.subarray(0, read).indexOf(10);
          offset = newline === -1 ? read : newline + 1;
        }
      }
      const output = parseLiveOutput(agent, buffer.toString("utf8", offset, read));
      return { key, output: { ...output, truncated: truncated || output.truncated } };
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    const errno = error as NodeJS.ErrnoException;
    if (isMissing(errno) || errno.code === "ELOOP" || errno.code === "EACCES") return noOutput;
    throw error;
  }
}

function liveReader(dir: string, project: string, thread: string): () => LiveSnapshot {
  let previous: LiveSnapshot | undefined;
  let file = noOutput;
  return () => {
    const view = threadView(dir, project, thread);
    let record = null;
    if (view.casmId !== null) {
      try {
        record = refreshRecord(dir, readRecord(dir, view.casmId));
      } catch (error) {
        if (!isMissing(error as NodeJS.ErrnoException)) throw error;
      }
    }
    const active = record?.status === "running" ? record : null;
    const running = active !== null;
    const agent = record?.agent ?? (view.agent || null);
    const startedAt = record?.turnStartedAt ?? record?.startedAt ?? null;
    const lastOutputAt = record?.lastOutputAt ?? null;
    const nextFile = active === null ? noOutput : readOutput(active.outputFile, active.agent, file);
    if (
      nextFile === file &&
      previous?.running === running &&
      previous.agent === agent &&
      previous.startedAt === startedAt &&
      previous.lastOutputAt === lastOutputAt
    )
      return previous;
    file = nextFile;
    previous = { ...file.output, running, agent, startedAt, lastOutputAt };
    return previous;
  };
}

export function readLiveSnapshot(dir: string, project: string, thread: string): LiveSnapshot {
  return liveReader(dir, project, thread)();
}

export function streamLive(
  dir: string,
  project: string,
  thread: string,
  res: ServerResponse,
): void {
  const read = liveReader(dir, project, thread);
  let last = read();
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-store",
    connection: "keep-alive",
  });
  const send = (snapshot: LiveSnapshot): void => {
    res.write(`event: live\ndata: ${JSON.stringify(snapshot)}\n\n`);
    if (!snapshot.running) res.end("event: done\ndata: {}\n\n");
  };
  send(last);
  if (!last.running) return;

  let heartbeat = Date.now();
  const timer = setInterval(() => {
    if (res.writableNeedDrain) return;
    try {
      const next = read();
      if (next !== last) {
        last = next;
        send(next);
        if (!next.running) clearInterval(timer);
      }
      if (next.running && Date.now() - heartbeat >= 15_000) {
        res.write(": keepalive\n\n");
        heartbeat = Date.now();
      }
    } catch {
      clearInterval(timer);
      res.end();
    }
  }, 250);
  res.on("close", () => clearInterval(timer));
}
