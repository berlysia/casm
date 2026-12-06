import { queryOptions, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { ChallengeResponse, InboxResponse, ThreadResponse } from "../types.ts";
import { projectBase } from "./model/routes.ts";
import { assertionCredential, assertionOptions } from "./model/webauthn.ts";

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export async function api<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...(body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
    ...(signal && { signal }),
  });
  const value = await response.json().catch(() => null);
  if (!response.ok) throw new Error(value?.error ?? `HTTP ${response.status}`);
  return value;
}

type Project = { name: string; cards: number; open: number; threads: number };
export const projectsQuery = queryOptions({
  queryKey: ["projects"],
  queryFn: ({ signal }) => api<Project[]>("/api/projects", undefined, signal),
});
export const projectKey = (p: string) => ["p", p] as const;
const hubPoll = { refetchInterval: 5000, refetchIntervalInBackground: true } as const;
export function hubPolling(hubDown: boolean) {
  return hubDown ? hubPoll : ({ refetchInterval: false } as const);
}
export function inboxQuery(p: string) {
  return queryOptions({
    queryKey: [...projectKey(p), "inbox"],
    queryFn: ({ signal }) => api<InboxResponse>(`${projectBase(p)}/inbox`, undefined, signal),
    ...hubPoll,
    refetchInterval: (query) => hubPolling(query.state.data?.hub.running === false).refetchInterval,
  });
}
export const threadBase = (p: string, id: string) =>
  `${projectBase(p)}/threads/${encodeURIComponent(id)}`;
export function threadQuery(p: string, id: string) {
  return queryOptions({
    queryKey: [...projectKey(p), "thread", id],
    queryFn: ({ signal }) => api<ThreadResponse>(threadBase(p, id), undefined, signal),
  });
}
export function memoryQuery(p: string) {
  return queryOptions({
    queryKey: [...projectKey(p), "memory"],
    queryFn: ({ signal }) =>
      api<{ index: string | null; topics: string[] }>(
        `${projectBase(p)}/memory`,
        undefined,
        signal,
      ),
  });
}
export function shelfQuery(p: string) {
  return queryOptions({
    queryKey: [...projectKey(p), "files"],
    queryFn: ({ signal }) => api<{ files: string[] }>(`${projectBase(p)}/files`, undefined, signal),
  });
}

export function useProjectEvents(project: string) {
  const cache = useQueryClient();
  const [connection, setConnection] = useState<"connecting" | "connected" | "reconnecting">(
    "connecting",
  );
  const [refreshError, setRefreshError] = useState<Error | null>(null);
  useEffect(() => {
    const source = new EventSource(`${projectBase(project)}/events`);
    let timer: number | undefined;
    const refresh = () => {
      clearTimeout(timer);
      void cache
        .invalidateQueries({ queryKey: projectKey(project) }, { throwOnError: true })
        .catch(setRefreshError);
    };
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    source.addEventListener("open", () => {
      setConnection("connected");
      refresh();
    });
    source.addEventListener("error", () => setConnection("reconnecting"));
    source.addEventListener("changed", () => {
      clearTimeout(timer);
      timer = window.setTimeout(refresh, 200);
    });
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
      source.close();
    };
  }, [cache, project]);
  return { connection, refreshError };
}

class MissingPasskey extends Error {}
export function actionError(prefix: string, error: unknown) {
  return error instanceof MissingPasskey ? error.message : prefix + errorText(error);
}

export const unsupportedPasskey = "このブラウザでは passkey（WebAuthn）を利用できません";
export async function sign(challengePath: string, body: unknown, signal?: AbortSignal) {
  const options = await api<ChallengeResponse>(challengePath, body, signal);
  if (!options.allowCredentials?.length)
    throw new MissingPasskey(
      "passkey が未登録です。hub 端末の `casm web enroll` が出す URL をこの端末で開いてください",
    );
  if (!navigator.credentials) throw new Error(unsupportedPasskey);
  const credential = await navigator.credentials.get({
    publicKey: assertionOptions(options),
    ...(signal && { signal }),
  });
  if (
    !(credential instanceof PublicKeyCredential) ||
    !(credential.response instanceof AuthenticatorAssertionResponse)
  )
    throw new Error("passkey を確認できませんでした");
  return assertionCredential({ id: credential.id, response: credential.response });
}
