import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, errorText, signOptions } from "./data.ts";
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

export function useUpgrade() {
  const [open, setOpen] = useState(false);
  const [signing, setSigning] = useState(false);
  const [error, setError] = useState("");
  const [waiting, setWaiting] = useState("");
  const status = useQuery({
    queryKey: ["system-upgrade"],
    queryFn: ({ signal }) => api<{ job: Job | null }>(path, undefined, signal),
    enabled: (query) => open || !!waiting || query.state.data?.job?.state === "pending",
    retry: false,
    refetchInterval: (query) =>
      waiting || query.state.data?.job?.state === "pending" ? 1200 : 15000,
  });
  const job = status.data?.job;
  const pending = job?.state === "pending";
  const check = useQuery({
    queryKey: ["main-version", job?.opId, job?.state],
    queryFn: ({ signal }) => api<Check>(path + "-check", {}, signal),
    enabled: open && status.isSuccess && !pending && !signing && !waiting,
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: 60000,
  });
  const info = check.data;
  const busy = signing || pending || !!waiting;
  async function start() {
    if (busy || !info) return;
    setError("");
    setSigning(true);
    try {
      const options = await api<ChallengeResponse & { opId: string }>(path + "-challenge", {
        to: info.to,
      });
      const credential = await signOptions(options);
      setWaiting(options.opId);
      await api(path, { opId: options.opId, credential });
    } catch (e) {
      setError(errorText(e));
    } finally {
      await status.refetch();
      setWaiting("");
      setSigning(false);
    }
  }
  const message = status.isError
    ? "接続を確認できません。再接続を待っています…"
    : pending
      ? labels[job.phase] + "中…（" + job.to.slice(0, 8) + "）"
      : job?.state === "failed"
        ? labels[job.phase] + "に失敗しました"
        : job?.state === "done"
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
    setOpen,
    busy,
    signing,
    start,
    message,
    summary,
    info,
    failed: job?.state === "failed" || status.isError,
    error: error || (check.isError ? errorText(check.error) : info?.reason),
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
