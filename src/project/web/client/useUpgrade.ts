import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, HttpError, signOptions } from "./data.ts";
import type { ChallengeResponse } from "../types.ts";

const labels = {
  fetch: "main の取得",
  install: "依存パッケージの導入",
  build: "Web のビルド",
  hub: "Hub の再起動",
  web: "Web の再起動",
};
type Job = {
  opId: string;
  state: "pending" | "done" | "failed";
  phase: keyof typeof labels;
  to: string;
};
type Check = { behind: number | null; reason: string; needed: boolean; to: string };
const path = "/api/system/upgrade";

export function useUpgrade(upgrading: boolean, stale: boolean) {
  const [open, setOpen] = useState(false);
  const [signing, setSigning] = useState(false);
  const [error, setError] = useState("");
  const [waiting, setWaiting] = useState("");
  const status = useQuery({
    queryKey: ["system-upgrade"],
    queryFn: ({ signal }) =>
      api<{ job: Job | null }>(
        path,
        undefined,
        AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      ),
    enabled: (query) =>
      open || upgrading || !!waiting || query.state.data?.job?.state === "pending",
    retry: false,
    refetchIntervalInBackground: true,
    refetchInterval: (query) =>
      upgrading || waiting || query.state.data?.job?.state === "pending" ? 1200 : 15000,
  });
  const job = status.data?.job;
  const pending = job?.state === "pending";
  // Only follow a job we submitted or observed in progress. A persisted
  // completion on the next page load must never trigger another reload.
  const completed = !!waiting && job?.opId === waiting && job.state === "done";
  useEffect(() => {
    if (signing || !status.isSuccess) return;
    if (pending) setWaiting(job.opId);
    else if (waiting && !completed) {
      setWaiting("");
      if (job?.opId !== waiting)
        setError("更新の受付を確認できません。再確認してから再試行してください");
    }
  }, [job, pending, waiting, signing, completed, status.isSuccess]);
  const check = useQuery({
    queryKey: ["main-version", job?.opId, job?.state],
    queryFn: ({ signal }) => api<Check>(path + "-check", {}, signal),
    enabled: open && status.isSuccess && !pending && !signing && !waiting && !upgrading,
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: 60000,
  });
  const info = check.data;
  const busy = !completed && (signing || pending || !!waiting || upgrading);
  async function start() {
    if (busy || !info) return;
    setError("");
    setSigning(true);
    let submitted = false;
    try {
      const options = await api<ChallengeResponse & { opId: string }>(path + "-challenge", {
        to: info.to,
      });
      const credential = await signOptions(options);
      submitted = true;
      setWaiting(options.opId);
      await api(path, { opId: options.opId, credential });
    } catch (e) {
      // The response can be lost after acceptance. Reconcile via GET only.
      if (!submitted || e instanceof HttpError) {
        setWaiting("");
        setError(
          e instanceof HttpError && e.status === 409
            ? "更新対象が変わりました。再確認してください"
            : "更新を開始できませんでした。本人確認と接続を確認して再試行してください",
        );
      }
    } finally {
      await status.refetch();
      setSigning(false);
    }
  }
  const message = status.isError
    ? "接続を確認できません。再接続を待っています…"
    : pending
      ? labels[job.phase] + "中…（" + job.to.slice(0, 8) + "）"
      : job?.state === "failed"
        ? labels[job.phase] + "に失敗しました"
        : job?.state === "done" && !stale && !busy
          ? "更新完了（" + job.to.slice(0, 8) + "）"
          : "";
  const summary = check.isError
    ? "main との差を確認できません"
    : !info
      ? "main を確認中…"
      : info.behind === null
        ? "配信版と main の差は不明です"
        : info.behind === 0
          ? "配信版は最新の main です"
          : "配信版は main より " + info.behind + " コミット古いです";
  return {
    completed,
    phase: pending ? job.phase : undefined,
    setOpen,
    busy,
    signing,
    start,
    message,
    summary,
    info,
    reconnecting: status.isError,
    failed: job?.state === "failed" || (status.isError && !busy),
    error: error || (check.isError ? "接続を確認して再試行してください" : info?.reason),
    canStart:
      !!info?.needed && !info.reason && check.isSuccess && !check.isFetching && status.isSuccess,
    checking: check.isFetching,
    refresh: () => {
      setError("");
      if (status.isError) void status.refetch();
      else void check.refetch();
    },
  };
}
