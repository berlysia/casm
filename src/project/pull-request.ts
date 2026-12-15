// GitHub operations are always scoped to the repository and refs in the signed plan.
import { spawnSync } from "node:child_process";
import { failure } from "../state.ts";
import type { DeliveryPlan } from "./types.ts";

type Pull = {
  title: string;
  body: string;
  number: number;
  state: string;
  headRefOid: string;
  headRefName: string;
  baseRefName: string;
  isCrossRepository: boolean;
  mergeStateStatus: string;
  reviewDecision: string;
};
const fields =
  "number,title,body,state,headRefOid,headRefName,baseRefName,isCrossRepository,mergeStateStatus,reviewDecision";
function gh(plan: DeliveryPlan, args: string[], env: NodeJS.ProcessEnv): string {
  const remote = plan
    .remote!.replace(/^git@([^:]+):/, "https://$1/")
    .replace(/^ssh:\/\/git@/, "https://")
    .replace(/^https?:\/\//, "")
    .replace(/\.git$/, "");
  const res = spawnSync("gh", ["pr", ...args, "--repo", remote], {
    cwd: plan.repo,
    env: { ...env, GH_PROMPT_DISABLED: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: 60_000,
  });
  if (args[0] === "checks" && res.status !== 0) {
    // gh also returns nonzero for a pending/failed check and for an empty required set.
    if ((res.status === 1 || res.status === 8) && res.stdout?.trim().startsWith("["))
      return res.stdout.trim();
    if (res.status === 1 && /no (required )?checks reported/i.test(res.stderr ?? "")) return "[]";
  }
  if (res.status !== 0)
    throw failure(4, (res.stderr?.trim() || res.error?.message || "gh failed").slice(-600));
  return res.stdout.trim();
}

export function mergePullRequest(
  plan: DeliveryPlan,
  message: { subject: string; body: string; description: string },
  previous: number | undefined,
  submitted: boolean,
  progress: (stage: string, detail: Record<string, unknown>) => void,
  env: NodeJS.ProcessEnv,
  beforeMerge: () => boolean,
  failedStage: "checks" | "review",
  updateBehind?: () => boolean,
): boolean {
  const { branch, head } = plan;
  let number = previous;
  if (!number) {
    const list = (): Pull[] =>
      JSON.parse(
        gh(
          plan,
          ["list", "--state", "open", "--head", branch, "--base", plan.target, "--json", fields],
          env,
        ),
      );
    let pr = list().find((p) => !p.isCrossRepository);
    if (!pr) {
      gh(
        plan,
        [
          "create",
          "--head",
          branch,
          "--base",
          plan.target,
          "--title",
          message.subject,
          "--body",
          message.description,
        ],
        env,
      );
      pr = list().find((p) => !p.isCrossRepository);
    }
    if (!pr) throw failure(4, "作成した PR が見つかりません");
    number = pr.number;
    progress("pr", { pr: number });
  }
  const pr: Pull = JSON.parse(gh(plan, ["view", String(number), "--json", fields], env));
  if (
    pr.isCrossRepository ||
    pr.headRefOid !== head ||
    pr.headRefName !== branch ||
    pr.baseRefName !== plan.target
  )
    throw failure(4, "PR の head または base が承認後に変わりました");
  if (pr.state === "OPEN") {
    if (pr.title !== message.subject || pr.body.replaceAll("\r\n", "\n") !== message.description)
      throw failure(4, "PR の題または概要が承認した内容と異なります");
    if (pr.mergeStateStatus === "BEHIND" && updateBehind?.()) return false;
    if (
      ["BEHIND", "UNKNOWN"].includes(pr.mergeStateStatus) ||
      ["REVIEW_REQUIRED", "CHANGES_REQUESTED"].includes(pr.reviewDecision)
    ) {
      progress("checks", { pr: number, reason: pr.reviewDecision || pr.mergeStateStatus });
      return false;
    }
    const checks: { name: string; bucket: string }[] = JSON.parse(
      gh(plan, ["checks", String(number), "--required", "--json", "name,bucket"], env),
    );
    const outstanding = checks.filter((c) => c.bucket !== "pass" && c.bucket !== "skipping");
    if (outstanding.length) {
      const failed = outstanding.some((c) => c.bucket === "fail" || c.bucket === "cancel");
      progress(failed ? failedStage : "checks", {
        ...(failed && failedStage === "review" ? { invalidated: true } : {}),
        pr: number,
        reason: outstanding
          .map((c) => c.name + " (" + c.bucket + ")")
          .join(", ")
          .slice(0, 600),
      });
      return false;
    }
    if (!submitted) {
      if (!beforeMerge()) return false;
      gh(
        plan,
        [
          "merge",
          String(number),
          "--merge",
          "--match-head-commit",
          head,
          "--subject",
          message.subject,
          "--body",
          message.body,
        ],
        env,
      );
      progress("merging", { pr: number });
    }
  } else if (pr.state !== "MERGED") throw failure(4, "PR が未マージのまま閉じられました");
  return true;
}
export function pullMergeCommit(
  plan: DeliveryPlan,
  number: number,
  env: NodeJS.ProcessEnv,
): string | null {
  const receipt = JSON.parse(gh(plan, ["view", String(number), "--json", "mergeCommit"], env));
  return receipt.mergeCommit?.oid ?? null;
}
