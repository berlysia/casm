import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import type { DeliveryPlan, ThreadView, VerifyView } from "../../types.ts";
import type { ChallengeResponse } from "../types.ts";
import { useStatus } from "./Shell.tsx";
import { actionError, api, projectKey, sign, threadBase } from "./data.ts";
import { threadHash } from "./model/routes.ts";
import { VERDICTS } from "./model/status.ts";
import { useThreadOperation, useWorkspace } from "./workspace-context.ts";

type Verdict = (typeof VERDICTS)[number];

export function useThreadClose(id: string, switching = false, name?: string) {
  const { archived, project, signing, setSigning, passkey, setSection, runThreadAction } =
    useWorkspace();
  const operation = useThreadOperation(id);
  const say = useStatus();
  const cache = useQueryClient();
  const disabled = archived || signing || switching || operation.locked;

  async function close(verdict: Verdict, plan?: DeliveryPlan, onApproved?: () => void) {
    if (disabled || passkey.current) return;
    await runThreadAction(id, plan ? "delivery" : `close:${verdict.id}`, async () => {
      const controller = new AbortController();
      passkey.current = controller;
      setSigning(true);
      say(plan ? "納品案を passkey で承認します…" : "passkey で確かめています…", "progress");
      try {
        const base = threadBase(project, id);
        const credential = await sign(
          base + "/close-challenge",
          { verdict: verdict.id, ...(plan && { merge: true, planId: plan.id }) },
          controller.signal,
        );
        controller.signal.throwIfAborted();
        const result = await api<{ planId?: string }>(base + "/close", { credential });
        if (result.planId) {
          onApproved?.();
          say((name ? name + " の" : "") + "納品案を承認しました。hub が処理します", "ok");
        } else {
          say(`${id} を「${verdict.label}（${verdict.id}）」で閉じました`, "ok");
          if (location.hash === threadHash(project, id)) setSection("chat");
        }
      } catch (error) {
        say(
          actionError(plan ? "納品案を承認できなかった: " : "閉じられなかった: ", error),
          "error",
        );
      } finally {
        passkey.current = null;
        setSigning(false);
        // Keep the client lock until the refreshed views can take over.
        await cache.invalidateQueries({ queryKey: projectKey(project) });
      }
    });
  }

  return { ...operation, disabled, close };
}

type PreviewedPlan = { plan: DeliveryPlan; targetRef: ThreadView["targetRef"] };

export function useDeliveryPlan(
  view: Pick<ThreadView, "thread" | "branch" | "targetRef" | "delivery">,
  detailVerifyState?: VerifyView["state"],
) {
  const { project, diagnostics, runThreadAction } = useWorkspace();
  const { thread, branch, targetRef } = view;
  const { action, checkingPlan, delivery } = useThreadOperation(thread);
  const say = useStatus();
  const cache = useQueryClient();
  // The result must reach any view opened while the request was running.
  const queryKey = [...projectKey(project), "delivery-plan", thread] as const;
  const { data: previewed } = useQuery<PreviewedPlan | null>({ queryKey, queryFn: skipToken });
  const obsolete =
    !!previewed &&
    (previewed.targetRef !== targetRef ||
      previewed.plan.branch !== branch ||
      (!!view.delivery?.head &&
        view.delivery.head !== previewed.plan.head &&
        !view.delivery.syncedHeads?.includes(previewed.plan.head)) ||
      (!!delivery && !checkingPlan));
  useEffect(() => {
    if (obsolete) {
      cache.setQueryData<PreviewedPlan | null>(
        [...projectKey(project), "delivery-plan", thread],
        (current) => (current === previewed ? null : current),
      );
    }
  }, [cache, project, thread, obsolete, previewed]);
  // Publish the first plan together with its enabled approval after the refetch.
  const plan = obsolete || action === "preview" ? undefined : previewed?.plan;
  const verifying =
    detailVerifyState === "running" || diagnostics?.threads[thread]?.verifyState === "running";
  const pending =
    action === "preview" || (action === "refresh-plan" && !plan)
      ? "納品案を確認中…"
      : delivery || action === "delivery"
        ? (delivery?.pending ?? "統合中…")
        : verifying
          ? "検査中…"
          : undefined;

  async function preview(request: "preview" | "refresh-plan") {
    if (verifying) return;
    await runThreadAction(thread, request, async () => {
      try {
        const result = await api<ChallengeResponse>(
          threadBase(project, thread) + "/close-challenge",
          { verdict: "adopted", merge: true },
        );
        if (!result.plan) throw new Error("納品案を取得できません");
        cache.setQueryData<PreviewedPlan>(queryKey, { plan: result.plan, targetRef });
      } catch (error) {
        say(actionError("納品案を表示できません　", error), "error");
      } finally {
        await cache.invalidateQueries({ queryKey: projectKey(project) });
      }
    });
  }

  return {
    plan,
    preview,
    clearPlan: () => cache.setQueryData(queryKey, null),
    pending,
    refreshPending: action === "refresh-plan" ? "納品案を更新中…" : undefined,
    verifying,
  };
}
