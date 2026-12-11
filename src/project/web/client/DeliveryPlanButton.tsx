import { GitMerge } from "lucide-react";
import type { DeliveryPlan } from "../../types.ts";
import { Button, cn, type ButtonProps } from "./ui/index.tsx";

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
          <span>{plan.intermediate ? "に中間統合する" : "に納品して枝を消す"}</span>
        </span>
      ) : (
        "納品案を確認"
      )}
    </Button>
  );
}
