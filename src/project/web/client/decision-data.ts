import { queryOptions, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import type { DecisionsResponse } from "../../types.ts";
import { flushSync } from "react-dom";
import { actionError, api, projectKey } from "./data.ts";
import { projectBase, projectHash } from "./model/routes.ts";

export function decisionHash(project: string) {
  return projectHash(project) + "/decisions";
}

export function decisionQuery<T>(project: string, resource: string) {
  return queryOptions({
    queryKey: [...projectKey(project), resource],
    queryFn: ({ signal }) => api<T>(projectBase(project) + "/" + resource, undefined, signal),
  });
}

// Wire format of GET policy. POST policy-challenge may leave out coordinatorTurns to keep it.
export type PolicySettings = {
  spawnPolicy: "auto" | "gate-tainted" | "manual";
  autonomousSpawnLimit: number;
  delivery: { mode: "auto" | "manual"; route?: "pr" | "direct" };
  coordinatorTurns: number;
};

export type DecisionSummary = Omit<DecisionsResponse, "items">;

// Navigation, withdrawal or a changed plan cancels a pending native prompt.
export function useDecisionAction(project: string, scope: string) {
  const cache = useQueryClient();
  const active = useRef<AbortController | null>(null);
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  useLayoutEffect(() => {
    setError("");
    return () => active.current?.abort();
  }, [scope]);

  async function run(label: string, action: (signal: AbortSignal) => Promise<void>) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    flushSync(() => {
      setPending(label);
      setError("");
    });
    try {
      await action(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted) setError(actionError("操作できませんでした　", cause));
    } finally {
      await cache.invalidateQueries({ queryKey: projectKey(project) });
      active.current = null;
      setPending("");
    }
  }
  return { pending, error, run };
}
