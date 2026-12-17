import { agy } from "../src/adapters/agy.ts";

// Only fixed labels leave the verifier. Never print a parse error, CLI response or tool input.
export function checkLive(
  output: string,
  exit: number | null,
  previous: string | null,
  command: string,
  marker: boolean,
  transcript: (id: string) => string,
) {
  let status = "invalid";
  let conversation = "missing";
  let commandCheck = "missing";
  let bypass = "unverified";
  let nativeId: string | null = null;
  try {
    const parsed = agy.parse(output, exit);
    status = parsed.status;
    nativeId = parsed.nativeId;
    const ids = new Set<string>();
    const steps = new Set<number>();
    let wrong = false;
    let explicit = false;
    let conflict = false;
    for (const line of output.split("\n").filter((s) => s.trim())) {
      const event = JSON.parse(line);
      const id = agy.events(line).nativeId;
      if (id) ids.add(id);
      const step = event.step_update;
      if (event.event !== "step_update" || step?.tool_name !== "run_command") continue;
      const args = step.tool_info?.parameters;
      if (!args) continue;
      if (Object.hasOwn(args, "BypassSandbox")) {
        if (args.BypassSandbox !== true) conflict = true;
        else if (args.CommandLine === command) explicit = true;
      }
      if (!Object.hasOwn(args, "CommandLine")) continue;
      if (args.CommandLine !== command || !Number.isSafeInteger(step.step_index)) wrong = true;
      else steps.add(step.step_index);
    }
    if (nativeId)
      conversation = ids.size === 1 && (!previous || previous === nativeId) ? "ok" : "mismatch";
    if (wrong || steps.size > 1) commandCheck = "mismatch";
    else if (steps.size === 1) commandCheck = "ok";
    if (conflict) bypass = "conflict";
    else if (commandCheck === "ok" && conversation === "ok" && nativeId)
      bypass = explicit ? "stream" : transcript(nativeId);
  } catch {
    status = "invalid";
  }
  const ok =
    exit === 0 &&
    status === "done" &&
    conversation === "ok" &&
    commandCheck === "ok" &&
    (bypass === "stream" || bypass === "transcript") &&
    marker;
  return {
    ok,
    nativeId,
    detail: `exit=${exit ?? "none"} status=${status} command=${commandCheck} conversation=${conversation} marker=${marker ? "ok" : "failed"} bypass=${bypass}`,
  };
}
