import type { ThreadResponse } from "../../types.ts";
import { clip } from "./text.ts";

// The hub supplies this message when the commit changes during verification.
// Other failures may contain verbatim command output.
export function verifyReason(reason: string): string {
  return reason.startsWith("検査中に作業枝が進みました")
    ? reason
        .replace("作業枝が進みました", "作業ブランチが更新されました")
        .replace("最新の作業枝", "最新の作業ブランチ")
    : reason;
}

type VerifySummary = {
  tone: "pending" | "ok" | "failed";
  text: string;
  tail?: string;
};

export function verifySummary({
  verify,
  verifyCommand,
  verifyWaiting,
}: Pick<ThreadResponse, "verify" | "verifyCommand" | "verifyWaiting">): VerifySummary | null {
  if (!verifyCommand) return null;
  const commit = verify?.commit ? `（${verify.commit.slice(0, 7)}）` : "";
  const command = clip(verify?.command ?? verifyCommand, 48);
  if (verifyWaiting && verify?.state !== "running")
    return { tone: "pending", text: `検査待ち　${command}　${verifyWaiting}` };
  if (!verify) return { tone: "pending", text: `検査待ち　${command}` };
  if (verify.state === "running") return { tone: "pending", text: `検査中　${command}${commit}` };
  if (verify.state === "passed") return { tone: "ok", text: `検査 通過　${command}${commit}` };
  if (verify.state === "skipped")
    return { tone: "pending", text: `検査 未実行　${verify.reason ?? ""}` };

  const exit = verify.exitCode !== null ? `　exit ${verify.exitCode}` : "";
  const reason = verify.reason ? `　${verifyReason(verify.reason)}` : "";
  return {
    tone: "failed",
    text: `検査 失敗　${command}${commit}${exit}${reason}`,
    ...(verify.tail ? { tail: verify.tail } : {}),
  };
}
