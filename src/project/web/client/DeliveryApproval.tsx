import { ReviewNotice, DeliveryNotice, DeliveryPlanButton } from "./DeliveryPlanButton.tsx";
import { ArrowUpRight } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { describePlan, type DeliveryPlan } from "../../types.ts";
import { readingPosition, rememberRow } from "./ChatScroll.tsx";
import type { DeliveryOwner } from "./model/timeline.ts";
import { VERDICTS } from "./model/status.ts";
import { useDeliveryPlan, useThreadClose } from "./thread-actions.ts";
import { ThreadProcessingBadge, ThreadStateBadge } from "./ThreadOperation.tsx";
import { AsyncButton, Badge, Button, Card } from "./ui/index.tsx";
import { useWorkspace } from "./workspace-context.ts";

const VERIFY_LABELS: Record<string, string> = {
  passed: "確認 通過",
  failed: "確認 失敗",
  running: "確認中",
  skipped: "確認は未実行",
};

function approvalDetail(plan: DeliveryPlan) {
  if (plan.intermediate)
    return `passkey で承認すると、hub が ${plan.target} に中間統合します。作業枝と worktree は残ります。`;
  const action =
    plan.route === "direct"
      ? `マージコミットを origin/${plan.target} に直接 push します。`
      : `作業枝を push し、PR の必須チェックとレビューを待って ${plan.target} にマージします。`;
  return `passkey で承認すると、hub が${action}納品先への到達を確認後、作業枝と worktree を削除します。`;
}

export function DeliveryApproval({ owner }: { owner: DeliveryOwner }) {
  const { openThread, diagnostics, positions } = useWorkspace();
  const name = owner.title || owner.thread;
  const { disabled, delivery, label, close } = useThreadClose(owner.thread, false, name);
  const { plan, preview, clearPlan, pending, refreshPending, verifying } = useDeliveryPlan(owner);
  const previewScroll = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (pending) return;
    const scroll = previewScroll.current;
    previewScroll.current = null;
    if (!plan || !scroll?.clientHeight || scroll.scrollHeight <= scroll.clientHeight) return;
    // Preserve the reader's current row before the chat follows the expanded card to the bottom.
    const position = readingPosition(positions, "coord");
    position.current = false;
    rememberRow(scroll, position);
  }, [pending, plan, positions]);
  const verify = diagnostics?.threads[owner.thread]?.verifyState;
  const automation = owner.delivery?.automation;
  const reason = automation?.state === "excluded" ? null : (delivery ?? owner.delivery)?.reason;
  // The hub takes these in without a person, so one line says what happens and opens the thread.
  if (automation?.state === "waiting" || automation?.state === "running")
    return (
      <div
        role="status"
        className="sys-divider sys-ok delivery-auto"
        data-card={`delivery:${owner.thread}`}
      >
        <div className="sys-body sys-thread-row">
          <span className="sys-text">
            <AsyncButton
              variant={null}
              size={null}
              className="thread-link sys-thread-title"
              title={name}
              onClick={() => openThread(owner.thread)}
            >
              {name}
            </AsyncButton>
            <span className="delivery-auto-label">
              {automation.state === "running" ? "自動統合中" : "自動統合は有効・取り込み待ち"}
            </span>
            {label && <ThreadProcessingBadge id={owner.thread} />}
          </span>
          {verify && (
            <Badge tone={verify === "passed" ? "green" : verify === "failed" ? "red" : "subtle"}>
              {VERIFY_LABELS[verify] ?? verify}
            </Badge>
          )}
        </div>
      </div>
    );
  return (
    <div className="msg msg-left msg-card" data-card={`delivery:${owner.thread}`}>
      <Card className="card-delivery">
        <div className="card-meta">
          <div className="marks">
            <strong className="card-owner">{name}</strong>
            {owner.title && owner.title !== owner.thread && (
              <Badge tone="subtle" className="id-text">
                {owner.thread}
              </Badge>
            )}
            {label ? (
              <ThreadProcessingBadge id={owner.thread} />
            ) : (
              <>
                <ThreadStateBadge thread={owner} />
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
        <ReviewNotice review={owner.delivery?.review} />
        <DeliveryNotice automation={automation} />
        <div className="option-list">
          <div className="option-item">
            <DeliveryPlanButton
              plan={plan}
              size="sm"
              className="option-btn"
              disabled={disabled || verifying}
              pending={pending}
              onClick={({ currentTarget }) => {
                if (plan) return close(VERDICTS[0], plan, clearPlan);
                previewScroll.current = currentTarget.closest(".conversation-scroll");
                return preview("preview");
              }}
            />
            {!label && (
              <div className="option-consequence">
                {plan
                  ? approvalDetail(plan)
                  : "head SHA・納品先・削除対象を表示します。まだ何も変わりません"}
              </div>
            )}
          </div>
          {plan && <pre className="delivery-plan">{describePlan(plan)}</pre>}
          {plan && (
            <div className="option-item">
              <Button
                variant="secondary"
                size="sm"
                className="delivery-plan-action"
                disabled={disabled || verifying}
                pending={refreshPending}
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
