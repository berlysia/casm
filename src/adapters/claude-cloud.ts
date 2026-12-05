// claude-cloud: the "CLI" is casm's own `__cloud-turn` child (src/cloud.ts), which reports JSON
// lines; proc.ts builds its launch, so argv here is never used to start a process.
import type { CloudLine } from "../cloud.ts";
import { failure } from "../state.ts";
import type { Adapter, OutputEvent } from "./types.ts";

function lines(output: string): CloudLine[] {
  const out: CloudLine[] = [];
  for (const line of output.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const value = JSON.parse(line) as CloudLine;
      if (typeof value === "object" && value !== null && typeof value.type === "string")
        out.push(value);
    } catch {
      // the child only prints JSON lines; anything else is ignored
    }
  }
  return out;
}
export const claudeCloud: Adapter = {
  command: "claude",
  capabilities: {
    supports: { live: false, mailbox: false },
    enabled: { live: false, mailbox: false },
    writeConfined: { linux: { verifiedVersion: null }, darwin: { verifiedVersion: null } },
    efforts: [],
  },
  argv: () => {
    throw failure(2, "claude-cloud turns are launched by casm __cloud-turn");
  },
  parse: (output, exitCode, knownNativeId = null) => {
    let nativeId = knownNativeId;
    let result: string | null = null;
    let status: "done" | "failed" | null = null;
    let reason: string | null = null;
    for (const line of lines(output)) {
      if (line.type === "session") nativeId = line.id;
      if (line.type === "failed") reason = line.reason;
      if (line.type === "turn") {
        result = line.result;
        status = line.status;
      }
    }
    if (status === "done") return { nativeId, result, status: "done", reason: null };
    if (status === "failed")
      return { nativeId, result, status: "failed", reason: "the cloud turn reported failed" };
    return {
      nativeId,
      result: null,
      status: "failed",
      reason: reason ?? `the cloud turn ended without a turn file (exit ${exitCode})`,
    };
  },
  events: (line) => {
    const value = JSON.parse(line) as CloudLine;
    const event: OutputEvent = { nativeId: null, tools: null, toolUses: [], texts: [] };
    if (value.type === "session") event.nativeId = value.id;
    return event;
  },
};
