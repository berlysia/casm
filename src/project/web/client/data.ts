import { queryOptions, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type {
  ChallengeResponse,
  DiagnosticsResponse,
  InboxResponse,
  ThreadResponse,
} from "../types.ts";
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

type Project = {
  outstanding?: string[];
  name: string;
  cards: number;
  open: number;
  threads: number;
};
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
export function diagnosticsQuery(project: string, hubDown = false) {
  return queryOptions({
    queryKey: [...projectKey(project), "diagnostics"],
    queryFn: async ({ signal }) => {
      const response = await fetch(projectBase(project) + "/diagnostics", { signal });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data: DiagnosticsResponse | null = await response.json().catch(() => null);
      return data?.coordinator && data.threads && data.hub ? data : null;
    },
    ...hubPoll,
    refetchInterval: (query) =>
      hubPolling(hubDown || query.state.data?.hub.running === false).refetchInterval,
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
      api<{ topics: { topic: string; description: string | null; at: string | null }[] }>(
        `${projectBase(p)}/memory`,
        undefined,
        signal,
      ),
  });
}
export function shelfQuery(p: string) {
  return queryOptions({
    queryKey: [...projectKey(p), "files"],
    queryFn: ({ signal }) =>
      api<{ files: { path: string; bytes: number; at: string | null; thread: string }[] }>(
        `${projectBase(p)}/files`,
        undefined,
        signal,
      ),
  });
}

export function useProjectEvents(project: string, archived: boolean) {
  const cache = useQueryClient();
  const [connection, setConnection] = useState<"connecting" | "connected" | "reconnecting">(
    "connecting",
  );
  const [refreshError, setRefreshError] = useState<Error | null>(null);
  useEffect(() => {
    if (archived) return;
    const url = `${projectBase(project)}/events`;
    const initialRetryDelay = 1000;
    const maxRetryDelay = 30_000;
    let source: EventSource | undefined;
    let refreshTimer: number | undefined;
    let retryTimer: number | undefined;
    let retryDelay = initialRetryDelay;
    const refresh = () => {
      clearTimeout(refreshTimer);
      void cache
        .invalidateQueries({ queryKey: projectKey(project) }, { throwOnError: true })
        .catch(setRefreshError);
    };
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    const connect = () => {
      const stream = new EventSource(url);
      source = stream;
      stream.addEventListener("open", () => {
        retryDelay = initialRetryDelay;
        setConnection("connected");
        refresh();
      });
      stream.addEventListener("error", () => {
        setConnection("reconnecting");
        // CONNECTING means the browser is still retrying this stream.
        if (stream.readyState === EventSource.CLOSED) {
          retryTimer = window.setTimeout(connect, retryDelay);
          retryDelay = Math.min(retryDelay * 2, maxRetryDelay);
        }
      });
      stream.addEventListener("archived", () => {
        stream.close();
        // Reconnect if the archive and restore both happened between two stream ticks.
        retryTimer = window.setTimeout(connect, initialRetryDelay);
        refresh();
      });
      stream.addEventListener("deleted", () => {
        stream.close();
        location.hash = "/";
      });
      stream.addEventListener("changed", () => {
        clearTimeout(refreshTimer);
        refreshTimer = window.setTimeout(refresh, 200);
      });
    };
    connect();
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      clearTimeout(refreshTimer);
      clearTimeout(retryTimer);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
      source?.close();
    };
  }, [cache, project, archived]);
  return { connection: archived ? undefined : connection, refreshError };
}

class MissingPasskey extends Error {}
export function actionError(prefix: string, error: unknown) {
  return error instanceof MissingPasskey ? error.message : prefix + errorText(error);
}

export const unsupportedPasskey = "このブラウザでは passkey（WebAuthn）を利用できません";
export async function sign(challengePath: string, body: unknown, signal?: AbortSignal) {
  const options = await api<ChallengeResponse>(challengePath, body, signal);
  return signOptions(options, signal);
}
export async function signOptions(options: ChallengeResponse, signal?: AbortSignal) {
  if (!options.allowCredentials?.length)
    throw new MissingPasskey(
      "passkey が未登録です。hub 端末で casm web enroll を実行し、登録用の URL をこの端末で開いてください",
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
