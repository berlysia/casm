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
