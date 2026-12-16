import { queryOptions, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type {
  ChallengeResponse,
  DiagnosticsResponse,
  InboxResponse,
  HistoryPage,
  ThreadResponse,
} from "../types.ts";
import type { QueueMessage } from "../../types.ts";
import { projectBase } from "./model/routes.ts";
import type { ShelfFile } from "./model/shelf.ts";
import { assertionCredential, assertionOptions } from "./model/webauthn.ts";

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export class HttpError extends Error {
  constructor(status: number, message: string, wait?: string) {
    super(message);
    this.status = status;
    if (wait) this.wait = wait;
  }
  readonly status: number;
  // The server's mark for a refusal that clears without the person (see FailureWait).
  readonly wait?: string;
}

export async function api<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...(body === undefined
      ? {}
      : {
          method: "POST",
          headers: {
            "content-type": body instanceof Blob ? "application/octet-stream" : "application/json",
          },
          body: body instanceof Blob ? body : JSON.stringify(body),
        }),
    ...(signal && { signal }),
  });
  const value = await response.json().catch(() => null);
  if (!response.ok)
    throw new HttpError(
      response.status,
      value?.error ?? `HTTP ${response.status}`,
      typeof value?.wait === "string" ? value.wait : undefined,
    );
  return value;
}

export type ProjectSummary = {
  outstanding?: string[];
  name: string;
  cards: number;
  open: number;
  threads: number;
};
export const projectsQuery = queryOptions({
  queryKey: ["projects"],
  queryFn: ({ signal }) => api<ProjectSummary[]>("/api/projects", undefined, signal),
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
export const historyPageSize = 50;
function mergeMessages(events: HistoryPage["events"], updates: QueueMessage[] = []) {
  if (!updates.length) return events;
  const bySeq = new Map(updates.map((message) => [message.seq, message]));
  return events.map((event) => bySeq.get(event.seq) ?? event);
}

// The queue stream patches original rows, including older pages. Only history reads
// advance the cursor so a notification cannot skip newly appended conversation rows.
type CachedThread = ThreadResponse & { queueVersions?: Record<number, number> };
export function updateQueue(
  cache: QueryClient,
  project: string,
  messages: QueueMessage[],
  cursor?: number,
) {
  for (const thread of new Set(messages.map((message) => message.thread))) {
    const updates = messages.filter((message) => message.thread === thread);
    cache.setQueriesData<CachedThread>(
      { queryKey: [...projectKey(project), "thread", thread] },
      (current) => {
        if (!current) return current;
        const versions = { ...current.queueVersions };
        const latest = updates.filter(
          ({ seq }) =>
            cursor === undefined || cursor >= Math.max(current.cursor ?? 0, versions[seq] ?? 0),
        );
        if (!latest.length) return current;
        if (cursor !== undefined) for (const { seq } of latest) versions[seq] = cursor;
        const bySeq = new Map(current.queueUpdates?.map((message) => [message.seq, message]));
        for (const message of latest) bySeq.set(message.seq, message);
        return {
          ...current,
          events: mergeMessages(current.events, latest),
          queueUpdates: [...bySeq.values()],
          queueVersions: versions,
        };
      },
    );
  }
}

function interveningUpdates(previous?: ThreadResponse, current?: ThreadResponse) {
  const known = new Set(previous?.queueUpdates);
  return current?.queueUpdates?.filter((message) => !known.has(message));
}

export function threadQuery(p: string, id: string, detail = false) {
  const queryKey = [...projectKey(p), "thread", id, ...(detail ? ["detail"] : [])] as const;
  return queryOptions({
    queryKey,
    queryFn: async ({ signal, client }): Promise<CachedThread> => {
      const previous = client.getQueryData<CachedThread>(queryKey);
      const last =
        previous?.olderBefore !== undefined
          ? (previous.cursor ?? previous.events.at(-1)?.seq)
          : undefined;
      const query = last !== undefined ? `afterSeq=${last}` : `limit=${historyPageSize}`;
      const fresh = await api<ThreadResponse>(
        threadBase(p, id) + "?" + query + (detail ? "&detail=1" : ""),
        undefined,
        signal,
      );
      const current = client.getQueryData<CachedThread>(queryKey);
      const delta = last !== undefined && current && fresh.olderBefore !== undefined;
      const updates =
        interveningUpdates(previous, current)?.filter(({ seq }) => {
          const version = current?.queueVersions?.[seq];
          return version === undefined || version >= (fresh.cursor ?? 0);
        }) ?? [];
      const events = delta ? [...current.events, ...fresh.events] : fresh.events;
      // A reconnect can miss the cooldown ending without any new ledger event.
      const waiting =
        (fresh.view.undelivered ?? []).concat(fresh.view.notices ?? []).filter(
          (event): event is QueueMessage =>
            event.kind === "message" && typeof event.canWithdraw === "boolean",
        );
      return {
        ...fresh,
        events: mergeMessages(events, [...waiting, ...(fresh.queueUpdates ?? []), ...updates]),
        queueUpdates: [...(fresh.queueUpdates ?? []), ...updates],
        queueVersions: Object.fromEntries(
          Object.entries(current?.queueVersions ?? {}).filter(
            ([, version]) => version > (fresh.cursor ?? 0),
          ),
        ),
        ...(delta && {
          olderBefore: current.olderBefore ?? null,
          replySources: { ...current.replySources, ...fresh.replySources },
          asides: { ...current.asides, ...fresh.asides },
        }),
      };
    },
  });
}

export async function loadOlder(
  cache: QueryClient,
  project: string,
  thread: string,
  detail = false,
) {
  const { queryKey } = threadQuery(project, thread, detail);
  const previous = cache.getQueryData(queryKey);
  const before = previous?.olderBefore;
  if (!before) return;
  const page = await cache.fetchQuery({
    queryKey: ["history", project, thread, before, detail],
    queryFn: ({ signal }) =>
      api<HistoryPage>(
        threadBase(project, thread) +
          `/events?limit=${historyPageSize}&beforeSeq=${before}` +
          (detail ? "&detail=1" : ""),
        undefined,
        signal,
      ),
    staleTime: 0,
  });
  cache.setQueryData(queryKey, (current) =>
    current?.olderBefore === before
      ? {
          ...current,
          events: [
            ...mergeMessages(page.events, interveningUpdates(previous, current)),
            ...current.events,
          ],
          olderBefore: page.olderBefore ?? null,
          replySources: { ...current.replySources, ...page.replySources },
          asides: { ...current.asides, ...page.asides },
        }
      : current,
  );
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
      api<{ files: ShelfFile[]; retired?: Record<string, string> }>(`${projectBase(p)}/files`, undefined, signal),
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
      stream.addEventListener("queue", (event: MessageEvent<string>) => {
        try {
          const { messages, cursor } = JSON.parse(event.data) as {
            messages: QueueMessage[];
            cursor: number;
          };
          updateQueue(cache, project, messages, cursor);
        } catch {
          refresh();
        }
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
// A card about a step that can be undone is answered without a passkey; an irreversible one
// is signed against a challenge bound to the option and the person's own words.
export type CardReply = { option?: number; text?: string };
export async function answerCard(
  base: string,
  card: { irreversible?: boolean; cardSha256: string },
  reply: CardReply,
  signal?: AbortSignal,
) {
  const body =
    card.irreversible === false
      ? { ...reply, cardSha256: card.cardSha256 }
      : { credential: await sign(`${base}/challenge`, reply, signal) };
  // Navigation can cancel signing, but once submitted we need the result even off-screen.
  signal?.throwIfAborted();
  return api<{ card: string; option: number | null; label: string | null; text?: string }>(
    `${base}/answer`,
    body,
  );
}
// The status line after an answer.
export function answeredText(result: {
  card: string;
  option: number | null;
  label: string | null;
  text?: string;
}): string {
  if (result.option === null) return `${result.card} に文で答えました`;
  return `${result.card} に ${result.option}（${result.label}）${result.text ? "と文で" : "と"}答えました`;
}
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
