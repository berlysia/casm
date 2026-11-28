import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { getAdapter } from "./adapters/index.ts";
import { envelope, sender } from "./envelope.ts";
import { parseHandle } from "./handle.ts";
import { milliseconds, signalGroup } from "./proc.ts";
import { ensureState, failure, findRecord } from "./state.ts";

export type Route = "live" | "mailbox";
export type SendOutput = { route: Route; state: "accepted" | "unknown"; messageId: string };
export type SendOptions = { target: string; message: string; from?: string; via?: Route };
export const mailboxDisabled = "mailbox: not enabled in this build (torifune support is plan-3)";
export async function send(
  options: SendOptions,
  env: NodeJS.ProcessEnv = process.env,
  dir = ensureState(),
): Promise<{ output: SendOutput; exitCode: number; reason: string | null }> {
  const target = parseHandle(options.target);
  if ("kind" in target || target.device !== null)
    throw failure(7, `Remote delivery is not enabled in this build (plan-5): ${options.target}`);
  const adapter = getAdapter(target.agent);
  const record = findRecord(dir, options.target);
  const nativeId =
    record?.nativeId ?? (target.nativeId.startsWith("casm-") ? null : target.nativeId);
  const reasons: string[] = [];
  let route: Route | null = null;
  for (const candidate of options.via === undefined
    ? (["live", "mailbox"] as const)
    : [options.via]) {
    if (!adapter.capabilities.enabled[candidate]) {
      reasons.push(
        candidate === "mailbox"
          ? mailboxDisabled
          : `live: not supported by ${target.agent} in this build`,
      );
    } else if (candidate === "live" && nativeId === null) {
      reasons.push("live: nativeId is not available yet");
    } else {
      route = candidate;
      break;
    }
  }
  if (route === null) throw failure(7, reasons.join("\n"));
  const body = envelope(options.message, sender(options.from, env));
  const messageId = randomUUID();
  const timeout = milliseconds(env, "CASM_SEND_TIMEOUT_MS", 10000);
  return await new Promise((resolve) => {
    const child = spawn(adapter.command, ["queue", "--thread", nativeId!, "--message", body], {
      shell: false,
      detached: true,
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      if (child.pid !== undefined) signalGroup(child.pid, "SIGKILL");
    }, timeout);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (data: string) => {
      stderr = (stderr + data).slice(-2000);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({
        output: { route, state: "unknown", messageId },
        exitCode: 8,
        reason: error.message,
      });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      const accepted = !expired && code === 0;
      resolve({
        output: { route, state: accepted ? "accepted" : "unknown", messageId },
        exitCode: accepted ? 0 : 8,
        reason: accepted
          ? null
          : expired
            ? "live delivery timed out; acceptance is unknown; not retried"
            : stderr || "live connection lost or queue failed; acceptance is unknown; not retried",
      });
    });
  });
}
