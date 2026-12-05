import { failure } from "../state.ts";
import { agy } from "./agy.ts";
import { claude } from "./claude.ts";
import { claudeCloud } from "./claude-cloud.ts";
import { codex } from "./codex.ts";
import { grok } from "./grok.ts";
import { opencode } from "./opencode.ts";
import type { Adapter } from "./types.ts";
export function getAdapter(agent: string): Adapter {
  if (agent === "claude") return claude;
  if (agent === "codex") return codex;
  if (agent === "opencode") return opencode;
  if (agent === "grok") return grok;
  if (agent === "agy") return agy;
  if (agent === "claude-cloud") return claudeCloud;
  throw failure(2, `Agent not implemented in this build: ${agent}`);
}
