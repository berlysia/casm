import { validId } from "../handle.ts";
import type { Adapter } from "./types.ts";

function extractId(value: { sessionId?: string; session_id?: string }): string | null {
  const rawId = typeof value.sessionId === "string" ? value.sessionId : value.session_id;
  return typeof rawId === "string" && validId(rawId) ? rawId : null;
}

function extractText(value: { result?: string; response?: string; text?: string }): string | null {
  if (typeof value.result === "string") return value.result;
  if (typeof value.response === "string") return value.response;
  if (typeof value.text === "string") return value.text;
  return null;
}

export const grok: Adapter = {
  command: "grok",
  capabilities: {
    supports: { live: true, mailbox: false },
    enabled: { live: true, mailbox: false },
    // Grok sandbox permits writes inside ~/.grok (including settings/hooks).
    writeConfined: {
      linux: { verifiedVersion: null },
      darwin: { verifiedVersion: null },
    },
    efforts: [],
  },
  argv: ({ prompt, write, nativeId, model }) => [
    "-p",
    "--output-format",
    "json",
    "--sandbox",
    write ? "workspace" : "read-only",
    ...(nativeId === null ? [] : ["-r", nativeId]),
    ...(model === null ? [] : ["--model", model]),
    "--",
    prompt,
  ],
  parse: (output, exitCode, knownNativeId = null) => {
    const value = JSON.parse(output) as {
      sessionId?: string;
      session_id?: string;
      result?: string;
      response?: string;
      text?: string;
      isError?: boolean;
      error?: string | { message?: string };
    };
    const nativeId = extractId(value) ?? knownNativeId;
    const result = extractText(value);
    const errText =
      typeof value.error === "string"
        ? value.error
        : typeof value.error?.message === "string"
          ? value.error.message
          : null;
    const failed =
      exitCode !== 0 || value.isError === true || Boolean(value.error) || nativeId === null;
    return {
      nativeId,
      result,
      status: failed ? "failed" : "done",
      reason: failed ? errText || result || "Grok CLI failed or sessionId missing" : null,
    };
  },
  events: (line) => {
    const value = JSON.parse(line) as {
      sessionId?: string;
      session_id?: string;
      result?: string;
      response?: string;
      text?: string;
    };
    const text = extractText(value);
    return {
      nativeId: extractId(value),
      tools: null,
      toolUses: [],
      texts: text === null ? [] : [text],
    };
  },
};
