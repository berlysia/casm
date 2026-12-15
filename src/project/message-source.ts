import type { Event } from "./types.ts";

// Only an explicit, attachment-free coordinator message may bypass the wake and delivery gates.
export function isNotice(e: Event) {
  return (
    e.kind === "message" &&
    e.origin === "agent" &&
    e.from === "coord" &&
    e.notice === true &&
    e.vouched !== true &&
    !e.attachments?.length &&
    e.readAction === undefined &&
    e.interrupt !== true
  );
}

// Show only a known tool name, never the session ID or untrusted text in a hub header.
const tools = new Map([
  ["codex", "Codex"],
  ["claude", "Claude Code"],
  ["claude-cloud", "Claude Cloud"],
  ["agy", "Antigravity"],
  ["opencode", "OpenCode"],
  ["grok", "Grok"],
]);

export function externalSender(from: unknown): string {
  const tool = typeof from === "string" ? tools.get(from.split(":", 1)[0]!) : undefined;
  return tool ? `外部エージェント（${tool}）` : "外部エージェント";
}
