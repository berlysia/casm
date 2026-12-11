import { useQuery } from "@tanstack/react-query";
import { ListChecks } from "lucide-react";
import { decisionHash, decisionQuery, type DecisionSummary } from "./decision-data.ts";

export function DecisionBadge({ project }: { project: string }) {
  const { data, isError } = useQuery(decisionQuery<DecisionSummary>(project, "decisions/summary"));
  const count = isError ? undefined : data?.counts.total;
  const label =
    count === undefined
      ? isError
        ? "判断集中ビュー（件数を取得できません）"
        : "判断集中ビュー（件数を取得中）"
      : `判断集中ビュー（未判断 ${count} 件）`;
  return (
    <a className="decision-entry" href={decisionHash(project)} aria-label={label} title={label}>
      <ListChecks size={16} aria-hidden="true" />
      <span>判断</span>
      <b>{count === undefined ? (isError ? "?" : "…") : count > 99 ? "99+" : count}</b>
    </a>
  );
}
