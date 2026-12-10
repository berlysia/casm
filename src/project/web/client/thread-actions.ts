import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { DeliveryPlan, ThreadView } from "../../types.ts";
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

export function useDeliveryPlan(view: Pick<ThreadView, "thread" | "branch" | "targetRef">) {
  const { project, runThreadAction } = useWorkspace();
  const { action, delivery } = useThreadOperation(view.thread);
  const say = useStatus();
  const cache = useQueryClient();
  const [previewed, setPreviewed] = useState<{
    plan: DeliveryPlan;
    targetRef: ThreadView["targetRef"];
  }>();
  if (
    previewed &&
    (previewed.targetRef !== view.targetRef ||
      (delivery && action !== "preview" && action !== "refresh-plan"))
  ) {
    // The active card stays mounted during delivery, but its plan is no longer actionable.
    setPreviewed(undefined);
  }
  const ready = previewed?.plan.branch === view.branch ? previewed.plan : undefined;

  async function preview(request: "preview" | "refresh-plan") {
    await runThreadAction(view.thread, request, async () => {
      try {
        const result = await api<ChallengeResponse>(
          threadBase(project, view.thread) + "/close-challenge",
          { verdict: "adopted", merge: true },
        );
        if (!result.plan) throw new Error("納品案を取得できません");
        setPreviewed({ plan: result.plan, targetRef: view.targetRef });
      } catch (error) {
        say(actionError("納品案を表示できません　", error), "error");
      } finally {
        await cache.invalidateQueries({ queryKey: projectKey(project) });
      }
    });
  }

  return { plan: ready, preview, clearPlan: () => setPreviewed(undefined) };
}
