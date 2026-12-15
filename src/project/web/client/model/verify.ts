import type { ThreadResponse } from "../../types.ts";
import { clip } from "./text.ts";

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
    return { tone: "pending", text: `確認待ち　${command}　${verifyWaiting}` };
  if (!verify) return { tone: "pending", text: `確認待ち　${command}` };
  if (verify.state === "running") return { tone: "pending", text: `確認中　${command}${commit}` };
  if (verify.state === "passed") return { tone: "ok", text: `確認 通過　${command}${commit}` };
  if (verify.state === "skipped")
    return { tone: "pending", text: `確認 未実行　${verify.reason ?? ""}` };

  const exit = verify.exitCode !== null ? `　exit ${verify.exitCode}` : "";
  const reason = verify.reason ? `　${verify.reason}` : "";
  return {
    tone: "failed",
    text: `確認 失敗　${command}${commit}${exit}${reason}`,
    ...(verify.tail ? { tail: verify.tail } : {}),
  };
}
