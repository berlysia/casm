import { ArrowUpRight, GitMerge } from "lucide-react";
import { describePlan } from "../../types.ts";
import type { DeliveryOwner } from "./model/timeline.ts";
import { VERDICTS } from "./model/status.ts";
import { useDeliveryPlan, useThreadClose } from "./thread-actions.ts";
import { ThreadProcessingBadge } from "./ThreadOperation.tsx";
import { AsyncButton, Badge, Button, Card, StateBadge } from "./ui/index.tsx";
import { useWorkspace } from "./workspace-context.ts";

const VERIFY_LABELS: Record<string, string> = {
  passed: "確認 通過",
  failed: "確認 失敗",
  running: "確認中",
  skipped: "確認は未実行",
};

export function DeliveryApproval({ owner }: { owner: DeliveryOwner }) {
  const { openThread, diagnostics } = useWorkspace();
  const name = owner.title || owner.thread;
  const { action, disabled, delivery, label, close } = useThreadClose(owner.thread, false, name);
  const { plan, preview, clearPlan } = useDeliveryPlan(owner);
  const merging = !!delivery || action === "delivery";
  const verify = diagnostics?.threads[owner.thread]?.verifyState;
  const reason = (delivery ?? owner.delivery)?.reason;
  return (
    <div className="msg msg-left msg-card" data-card={`delivery:${owner.thread}`}>
      <Card className="card-delivery">
        <div className="card-meta">
          <div className="marks">
            <strong className="card-owner">{name}</strong>
            {owner.title && owner.title !== owner.thread && (
              <Badge tone="subtle">{owner.thread}</Badge>
            )}
            {label ? (
              <ThreadProcessingBadge id={owner.thread} />
            ) : (
              <>
                <StateBadge state={owner.state} />
                <Badge tone="amber">納品の承認</Badge>
              </>
            )}
            {verify && (
              <Badge tone={verify === "passed" ? "green" : verify === "failed" ? "red" : "subtle"}>
                {VERIFY_LABELS[verify] ?? verify}
              </Badge>
            )}
          </div>
          <AsyncButton
            variant="secondary"
            size="xs"
            className="btn-open-thread"
            onClick={() => openThread(owner.thread)}
          >
            <span>スレッドを開く</span>
            <ArrowUpRight className="size-3" aria-hidden="true" />
          </AsyncButton>
        </div>
        {(!label || delivery) && (
          <p className="card-question">
            {delivery ? delivery.label : `${name} の作業枝 ${owner.branch} を納品しますか。`}
            {!label && owner.delivery?.stage !== "review" && owner.delivery?.next}
            {reason && `（${reason}）`}
          </p>
        )}
        {plan && <pre className="delivery-plan">{describePlan(plan)}</pre>}
        <div className="option-list">
          <div className="option-item">
            <Button
              variant="merge"
              size="sm"
              className="option-btn"
              disabled={disabled}
              pending={merging ? "統合中…" : action === "preview" ? "確認中…" : undefined}
              onClick={plan ? () => close(VERDICTS[0], plan, clearPlan) : () => preview("preview")}
            >
              <GitMerge className="size-4" aria-hidden="true" />
              <span>
                {plan
                  ? plan.intermediate
                    ? plan.target + " に中間統合する"
                    : plan.defaultBranch + " に納品して枝を消す"
                  : "納品案を確認"}
              </span>
            </Button>
            {!label && (
              <div className="option-consequence">
                {plan
                  ? "passkey で承認すると、hub が push・PR・チェック待ち・merge commit での取り込み・枝の削除まで進めます"
                  : "head SHA・納品先・削除対象を表示します。まだ何も変わりません"}
              </div>
            )}
          </div>
          {plan && (
            <div className="option-item">
              <Button
                variant="secondary"
                size="sm"
                disabled={disabled}
                pending={action === "refresh-plan" ? "確認中…" : undefined}
                onClick={() => preview("refresh-plan")}
              >
                納品案を更新
              </Button>
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
