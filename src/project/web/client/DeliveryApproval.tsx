import { useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, GitMerge } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { describePlan, type DeliveryPlan } from "../../types.ts";
import type { ChallengeResponse } from "../types.ts";
import { useStatus } from "./Shell.tsx";
import { actionError, api, projectKey, sign, threadBase } from "./data.ts";
import type { DeliveryOwner } from "./model/timeline.ts";
import { Badge, Button, Card, StateBadge } from "./ui/index.tsx";
import { useWorkspace } from "./workspace-context.ts";

const VERIFY_LABELS: Record<string, string> = {
  passed: "確認 通過",
  failed: "確認 失敗",
  running: "確認中",
  skipped: "確認は未実行",
};

// The thread pane's merge box, carried into the coordinator pane as a card: the person reads
// the same delivery plan and approves it with the same passkey request, without opening the
// thread. The hub then pushes, merges and deletes the branch as it does for the merge box.
export function DeliveryApproval({ owner }: { owner: DeliveryOwner }) {
  const { archived, project, signing, setSigning, passkey, openThread, diagnostics } =
    useWorkspace();
  const say = useStatus();
  const cache = useQueryClient();
  const [plan, setPlan] = useState<DeliveryPlan | null>(null);
  const active = useRef<AbortController | null>(null);
  const disabled = archived || signing;
  const base = threadBase(project, owner.thread);
  const name = owner.title || owner.thread;
  // The card leaves the pane once the hub takes the delivery over; stop a pending approval.
  useLayoutEffect(() => () => active.current?.abort(), []);
  const ready =
    plan &&
    plan.branch === owner.branch &&
    (plan.target === owner.targetRef?.replace(/^refs\/heads\//, "") || !plan.intermediate);
  async function preview() {
    try {
      const result = await api<ChallengeResponse>(base + "/close-challenge", {
        verdict: "adopted",
        merge: true,
      });
      if (!result.plan) throw new Error("納品案を取得できません");
      setPlan(result.plan);
    } catch (error) {
      say(actionError("納品案を表示できません　", error), "error");
    } finally {
      await cache.invalidateQueries({ queryKey: projectKey(project) });
    }
  }
  async function approve(approved: DeliveryPlan) {
    if (disabled || passkey.current) return;
    const controller = new AbortController();
    passkey.current = active.current = controller;
    setSigning(true);
    say("納品案を passkey で承認します…", "progress");
    try {
      const credential = await sign(
        base + "/close-challenge",
        { verdict: "adopted", merge: true, planId: approved.id },
        controller.signal,
      );
      controller.signal.throwIfAborted();
      active.current = null;
      await api(base + "/close", { credential });
      say(`${name} の納品案を承認しました。hub が処理します`, "ok");
    } catch (error) {
      if (active.current === controller && controller.signal.aborted) say("");
      else say(actionError("納品案を承認できなかった: ", error), "error");
    } finally {
      active.current = passkey.current = null;
      setSigning(false);
      await cache.invalidateQueries({ queryKey: projectKey(project) });
    }
  }
  const verify = diagnostics?.threads[owner.thread]?.verifyState;
  const delivery = owner.delivery;
  return (
    <div className="msg msg-left msg-card" data-card={`delivery:${owner.thread}`}>
      <Card className="card-delivery">
        <div className="card-meta">
          <div className="marks">
            <strong className="card-owner">{name}</strong>
            {owner.title && owner.title !== owner.thread && (
              <Badge tone="subtle">{owner.thread}</Badge>
            )}
            <StateBadge state={owner.state} />
            <Badge tone="amber">納品の承認</Badge>
            {verify && (
              <Badge tone={verify === "passed" ? "green" : verify === "failed" ? "red" : "subtle"}>
                {VERIFY_LABELS[verify] ?? verify}
              </Badge>
            )}
          </div>
          <Button
            variant="secondary"
            size="xs"
            className="btn-open-thread"
            onClick={() => openThread(owner.thread)}
          >
            <span>スレッドを開く</span>
            <ArrowUpRight className="size-3" aria-hidden="true" />
          </Button>
        </div>
        <p className="card-question">
          {name} の作業枝 {owner.branch} を納品しますか。
          {delivery && delivery.stage !== "review" && delivery.next}
          {delivery?.reason && `（${delivery.reason}）`}
        </p>
        {ready && <pre className="delivery-plan">{describePlan(plan)}</pre>}
        <div className="option-list">
          <div className="option-item">
            <Button
              variant="merge"
              size="sm"
              className="option-btn"
              disabled={disabled}
              onClick={ready ? () => approve(plan) : preview}
            >
              <GitMerge className="size-4" aria-hidden="true" />
              <span>
                {ready
                  ? plan.intermediate
                    ? plan.target + " に中間統合する"
                    : plan.defaultBranch + " に納品して枝を消す"
                  : "納品案を確認"}
              </span>
            </Button>
            <div className="option-consequence">
              {ready
                ? "passkey で承認すると、hub が push・PR・チェック待ち・merge commit での取り込み・枝の削除まで進めます"
                : "head SHA・納品先・削除対象を表示します。まだ何も変わりません"}
            </div>
          </div>
          {ready && (
            <div className="option-item">
              <Button variant="secondary" size="sm" disabled={disabled} onClick={preview}>
                納品案を更新
              </Button>
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
