export const agents = ["claude", "codex", "agy", "opencode", "grok", "claude-cloud"] as const;
export type Agent = (typeof agents)[number];
export type Handle =
  | { device: string | null; agent: Agent; nativeId: string }
  | { device: string; kind: "tf"; sessionId: string };

export function validId(value: string): boolean {
  return /^[A-Za-z0-9._-]{1,128}$/.test(value) && value !== "." && value !== "..";
}

export function hasSyntheticPrefix(id: string): boolean {
  return /^(?:casm|pedum)-/.test(id);
}
export function validUUID(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}
export function parseHandle(value: string): Handle {
  const match = /^(?:([^/]+)\/)?([^:]+):([^:]+)$/.exec(value);
  const [, device, agent, id] = match ?? [];
  if (!agent || !id || !validId(id) || (device !== undefined && !validId(device))) {
    throw Object.assign(new Error(`Invalid handle: ${value}`), { exitCode: 2 });
  }
  if (agent === "tf" && device !== undefined) return { device, kind: "tf", sessionId: id };
  if (
    !agents.includes(agent as Agent) ||
    (hasSyntheticPrefix(id) && !validUUID(id.slice(id.indexOf("-") + 1)))
  )
    throw Object.assign(new Error(`Invalid handle: ${value}`), { exitCode: 2 });
  return { device: device ?? null, agent: agent as Agent, nativeId: id };
}

export function formatHandle(handle: Handle): string {
  const prefix = handle.device === null ? "" : `${handle.device}/`;
  return "kind" in handle
    ? `${prefix}tf:${handle.sessionId}`
    : `${prefix}${handle.agent}:${handle.nativeId}`;
}
