import { useQuery } from "@tanstack/react-query";
import { ListChecks } from "lucide-react";
import { decisionHash, decisionQuery, type DecisionSummary } from "./decision-data.ts";

export function DecisionBadge({ project }: { project: string }) {
  const { data } = useQuery(decisionQuery<DecisionSummary>(project, "decisions/summary"));
  const count = data?.counts.total;
  const label = count === undefined ? "判断集中ビュー（件数を取得中または取得できません）" : `判断集中ビュー（未判断 ${count} 件）`;
  return (
    <a className="decision-entry" href={decisionHash(project)} aria-label={label} title={label}>
      <ListChecks size={16} aria-hidden="true" />
      <span>判断</span>
      <b>{count === undefined ? "…" : count > 99 ? "99+" : count}</b>
    </a>
  );
}
