import { describeWebPlan, deliveryText } from "./model/delivery.ts";
import { decisionHash } from "./decision-data.ts";
import { ReviewNotice, DeliveryNotice, DeliveryPlanButton } from "./DeliveryPlanButton.tsx";
import { ArrowUpRight, ChevronRight } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import type { DeliveryPlan } from "../../types.ts";
import { readingPosition, rememberRow } from "./ChatScroll.tsx";
import type { DeliveryOwner } from "./model/timeline.ts";
import { VERDICTS } from "./model/status.ts";
import { useDeliveryPlan, useThreadClose } from "./thread-actions.ts";
import { PlanProblemNote } from "./PlanProblem.tsx";
import { AutoWaitText, ThreadProcessingBadge, ThreadStateBadge } from "./ThreadOperation.tsx";
import { AsyncButton, Badge, Button, Card } from "./ui/index.tsx";
import { useWorkspace } from "./workspace-context.ts";

const VERIFY_LABELS: Record<string, string> = {
  passed: "検査 通過",
  failed: "検査 失敗",
  running: "検査中",
  skipped: "検査は未実行",
};

function approvalDetail(plan: DeliveryPlan) {
  if (plan.intermediate)
    return `passkey で承認すると、hub が ${plan.target} に中間統合します。作業ブランチと worktree は残ります。`;
  const action =
    plan.route === "direct"
      ? `マージコミットを origin/${plan.target} に直接 push します。`
      : `作業ブランチを push し、PR の必須チェックとレビューを待って ${plan.target} にマージします。`;
  return `passkey で承認すると、hub が${action}取り込みを確認してから、作業ブランチと worktree を削除します。`;
}

export function DeliveryApproval({ owner }: { owner: DeliveryOwner }) {
  const { project, openThread, diagnostics, positions } = useWorkspace();
  const name = owner.title || owner.thread;
  const { disabled, delivery, label, close } = useThreadClose(owner.thread, false, name);
  const { plan, preview, clearPlan, pending, refreshPending, verifying, problem } =
    useDeliveryPlan(owner);
  const previewScroll = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    // Opening the details grows the card before the plan arrives.
    const scroll = previewScroll.current;
    if (!pending) previewScroll.current = null;
    if (!pending && !plan) return;
    if (!scroll?.clientHeight || scroll.scrollHeight <= scroll.clientHeight) return;
    // Preserve the reader's current row before the chat follows the expanded card to the bottom.
    const position = readingPosition(positions, "coord");
    position.current = false;
    rememberRow(scroll, position);
  }, [pending, plan, positions]);
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const verify = diagnostics?.threads[owner.thread]?.verifyState;
  const automation = owner.delivery?.automation;
  const reason = automation?.state === "excluded" ? null : (delivery ?? owner.delivery)?.reason;
  // Back with the coordinator: the card keeps its place and says when it can be approved.
  const recheck = delivery ? undefined : owner.delivery?.recheck;
  if (owner.delivery?.resolutionPending && !recheck && !delivery)
    return (
      <div className="msg msg-left msg-card" data-card={`delivery:${owner.thread}`}>
        <Card className="card-delivery">
          <strong>{name}</strong>　<code>{owner.thread}</code>
          <p>
            <a href={decisionHash(project) + "?thread=" + encodeURIComponent(owner.thread)}>
              承認後の変更を比較する
            </a>
          </p>
        </Card>
      </div>
    );
  // The hub takes these in without a person, so one line says what happens and opens the thread.
  // The client may already hold one the hub is about to take in (automaticDelivery); its wait
  // still reads from the decision list.
  const auto = !recheck && automation?.state !== "running" && owner.delivery?.auto;
  if (auto || (!recheck && (automation?.state === "waiting" || automation?.state === "running")))
    return (
      <div
        role="status"
        // Waiting reads grey like any passive wait; only the hub's own run stays green.
        className={
          auto ? "sys-divider delivery-auto delivery-auto-wait" : "sys-divider sys-ok delivery-auto"
        }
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
              {automation?.state === "running" ? (
                "自動統合中"
              ) : auto ? (
                <AutoWaitText label={deliveryText(owner.delivery!.label)} />
              ) : (
                "自動統合は有効・取り込み待ち"
              )}
            </span>
            {label && !auto && <ThreadProcessingBadge id={owner.thread} />}
          </span>
          {verify && (
            <Badge tone={verify === "passed" ? "green" : verify === "failed" ? "red" : "subtle"}>
              {VERIFY_LABELS[verify] ?? verify}
            </Badge>
          )}
        </div>
      </div>
    );
  // Keep the same button from preview to approval as details expand below it.
  const expanded = open || !!plan;
  return (
    <div className="msg msg-left msg-card" data-card={`delivery:${owner.thread}`}>
      <Card className="card-delivery card-delivery-compact">
        <div className="delivery-row">
          <div className="delivery-thread">
            {owner.title && owner.title !== owner.thread && (
              <strong className="card-owner" title={name}>
                {name}
              </strong>
            )}
            <AsyncButton
              variant="ghost"
              size="xs"
              className="btn-open-thread id-text"
              aria-label="スレッドを開く"
              aria-description={owner.thread}
              title={name}
              onClick={() => openThread(owner.thread)}
            >
              {owner.thread}
              <ArrowUpRight className="size-3" aria-hidden="true" />
            </AsyncButton>
          </div>
          {label ? (
            <ThreadProcessingBadge id={owner.thread} />
          ) : (
            <Badge tone="amber">{recheck ? "確認待ち" : "納品の承認"}</Badge>
          )}
          {verify && (
            <Badge tone={verify === "passed" ? "green" : verify === "failed" ? "red" : "subtle"}>
              {VERIFY_LABELS[verify] ?? verify}
            </Badge>
          )}
          <Button
            variant="ghost"
            size="xs"
            className="delivery-row-toggle"
            aria-expanded={expanded}
            aria-controls={bodyId}
            onClick={() => setOpen(!expanded)}
          >
            <ChevronRight className="size-3" aria-hidden="true" />
            <span>詳細</span>
          </Button>
          <DeliveryPlanButton
            plan={plan}
            size="xs"
            className="delivery-row-action"
            disabled={disabled || verifying || !!recheck}
            pending={pending}
            onClick={({ currentTarget }) => {
              if (plan) return close(VERDICTS[0], plan, clearPlan);
              setOpen(true);
              previewScroll.current = currentTarget.closest(".conversation-scroll");
              return preview("preview");
            }}
          />
        </div>
        <div id={bodyId} className="delivery-row-body" hidden={!expanded}>
          {!label && (
            <div className="marks">
              <ThreadStateBadge thread={owner} />
            </div>
          )}
          {(!label || delivery) && (
            <p className="card-question">
              {delivery
                ? deliveryText(delivery.label)
                : `${name} の作業ブランチ ${owner.branch} を納品しますか？`}
              {!label && owner.delivery && owner.delivery.stage !== "review" &&
                deliveryText(owner.delivery.next)}
              {reason && `（${reason}）`}
            </p>
          )}
          <ReviewNotice review={owner.delivery?.review} />
          <DeliveryNotice automation={automation} />
          {!label && (
            <div className="option-consequence">
              {plan
                ? approvalDetail(plan)
                : "「納品案を確認」で対象のコミット、納品先、削除対象を表示します。この時点では承認されません。"}
            </div>
          )}
        </div>
        <PlanProblemNote problem={recheck ? { text: deliveryText(recheck), waiting: true } : problem} />
        <div className="option-list" hidden={!plan}>
          {plan && <pre className="delivery-plan">{describeWebPlan(plan)}</pre>}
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
