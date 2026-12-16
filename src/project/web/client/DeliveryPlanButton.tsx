import { deliveryText } from "./model/delivery.ts";
import type { CoordinatorReview } from "../../types.ts";
import { formatTime } from "./model/text.ts";
import { GitMerge } from "lucide-react";
import type { DeliveryAutomation, DeliveryPlan } from "../../types.ts";
import { Button, cn, type ButtonProps } from "./ui/index.tsx";

export function ReviewNotice({ review }: { review: CoordinatorReview | undefined }) {
  if (!review) return null;
  return (
    <span className="block text-sm [overflow-wrap:anywhere]">
      <strong>調整役確認済み</strong>　<time dateTime={review.at}>{formatTime(review.at)}</time>　
      <code title={review.head}>{review.head.slice(0, 8)}</code>
      <span className="block text-[var(--fg-secondary)]">{review.checks}</span>
    </span>
  );
}

export function DeliveryNotice({ automation }: { automation: DeliveryAutomation | undefined }) {
  if (!automation) return null;
  const { state } = automation;
  const [label, detail] = {
    waiting: ["自動統合は有効・取り込み待ち", "検査を通過すると自動で統合されます。"],
    running: ["自動統合中", "手動の承認は不要です。"],
    approved: ["手動で承認済み", "納品を進めています。"],
    excluded: ["自動統合は有効・この案件は対象外", "手動で統合するか判断してください。"],
    manual: ["自動統合は無効", "統合するには手動で承認してください。"],
  }[state];
  return (
    <span className="block text-sm [overflow-wrap:anywhere]" role="status">
      <strong className={state === "excluded" ? "text-[var(--amber-fg)]" : "text-[var(--fg)]"}>
        {label}
      </strong>
      {state === "excluded" && (
        <span className="block whitespace-pre-line">{deliveryText(automation.reason)}</span>
      )}
      <span className="block text-[var(--fg-secondary)]">{detail}</span>
    </span>
  );
}

export function DeliveryPlanButton({
  plan,
  className,
  ...props
}: Pick<ButtonProps, "disabled" | "pending" | "onClick" | "className" | "size"> & {
  plan: DeliveryPlan | null | undefined;
}) {
  const branch = plan?.intermediate ? plan.target : plan?.defaultBranch;
  return (
    <Button {...props} variant="merge" className={cn("delivery-plan-action", className)}>
      <GitMerge className="size-4 shrink-0" aria-hidden="true" />
      {plan ? (
        <span className="inline-flex min-w-0 items-center gap-1 whitespace-nowrap">
          <span className="truncate" title={branch}>
            {branch}
          </span>{" "}
          <span>{plan.intermediate ? "への中間統合を承認" : "への取り込みを承認"}</span>
        </span>
      ) : (
        "納品案を確認"
      )}
    </Button>
  );
}
