import { hiddenControl } from "./control.ts";
import type { Proto } from "./protocol.ts";

export type Publication = { subject: string; body: string; description: string };

// Only explicitly supplied public copy goes into Git or GitHub. Never mine reports or prompts.
// Reject common accidental disclosures as a second line of defence, including in path fallbacks.
function publishable(value: string) {
  return (
    !value
      .split(/\r\n|[\r\n\u0085\u2028\u2029]/)
      .some((line) => hiddenControl(line.toLowerCase())) &&
    !/(?:~?\/(?:home|Users|tmp|private|var|root|mnt|opt|etc|workspace)\/|~\/|\b[a-z]:[\\/]|\\\\|-----BEGIN .*PRIVATE KEY|\b(?:gh[pousr]_|github_pat_|sk-|AKIA)[\w-]{8,}|(?:token|password|secret|api[_-]?key)\s*[:=]|bearer\s+\S+|:\/\/[^/\s]+@)/i.test(
      value,
    )
  );
}

function publicText(value: unknown) {
  return typeof value === "string" && publishable(value) ? value.trim().replaceAll("@", "＠") : "";
}

export function fallbackSubject(files: string[], id: string, action = "更新") {
  const paths = files.filter(Boolean);
  const first = publicText(paths[0])
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replaceAll("<", "＜")
    .replaceAll(">", "＞");
  const name = first ? Array.from(first).slice(0, 38).join("") : "作業内容";
  const count = paths.length > 1 ? " ほか " + (paths.length - 1) + " 件" : "";
  const type = paths.length && paths.every((p) => /\.mdx?$/i.test(p)) ? "docs" : "chore";
  return type + ": " + name + count + " を" + action + " (" + id.slice(0, 10) + ")";
}

export function changeMessage(
  draft: Proto | undefined,
  alternative: string,
  thread: string,
  turn?: number,
) {
  const subject = publicText(draft?.subject) || alternative;
  const why = publicText(draft?.why)
    .split("\n")
    .filter((line) =>
      /^(intent|decision|rejected|constraint|learned)(?:\([\w./-]+\))?: \S/.test(line),
    )
    .join("\n");
  const trailer = "Casm-Thread: " + thread + (turn === undefined ? "" : "\nCasm-Turn: " + turn);
  return { subject, body: [why, trailer].filter(Boolean).join("\n\n") };
}

export function publication(
  draft: Proto | undefined,
  alternative: string,
  thread: string,
): Publication {
  const message = changeMessage(draft, alternative, thread);
  return { ...message, description: publicText(draft?.description) };
}

export function pullBody(message: Publication, verification: string) {
  const intro = message.description || message.subject;
  return [intro, verification && "## 見立てと確認\n\n" + verification].filter(Boolean).join("\n\n");
}
