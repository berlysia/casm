import { failure } from "../state.ts";
import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { opencode } from "./opencode.ts";
import type { Adapter } from "./types.ts";
export function getAdapter(agent: string): Adapter {
  if (agent === "claude") return claude;
  if (agent === "codex") return codex;
  if (agent === "opencode") return opencode;
  throw failure(2, `Agent not implemented in this build: ${agent} (plan-3)`);
}
