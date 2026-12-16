import { useState, type FormEvent } from "react";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CoordinatorSetting, ModelsResponse } from "../types.ts";
import { actionError, api, projectKey, sign } from "./data.ts";
import {
  coordinatorLabel,
  effortText,
  modelLabel,
  modelParts,
  sameSetting,
} from "./model/models.ts";
import { projectBase } from "./model/routes.ts";
import { useStatus } from "./Shell.tsx";
import { useWorkspace } from "./workspace-context.ts";
import { Button } from "./ui/index.tsx";

export const COORDINATOR_AGENTS = ["claude", "codex", "agy"] as const;

// The CLIs are asked once per server-side cache period (agy and codex take a few seconds).
export const modelsQuery = queryOptions({
  queryKey: ["models"],
  queryFn: ({ signal }) => api<ModelsResponse>("/api/models", undefined, signal),
  staleTime: 10 * 60 * 1000,
});

// "agy · gemini-4-neon-high" for a session; when casm passed no model, the one the session ran
// (ranModel) or the CLI's default is named.
export function AgentModel({
  agent,
  model,
  effort,
  ranModel = null,
  className = "badge badge-subtle",
}: CoordinatorSetting & { ranModel?: string | null; className?: string }) {
  const { data } = useQuery(modelsQuery);
  if (!agent) return null;
  const label = modelLabel({ agent, model, effort }, data, ranModel);
  return (
    <span className={className} title={label}>
      {label}
    </span>
  );
}

// The coordinator's agent and model, and a form to switch them (passkey). The running session
// keeps its model; the hub hands the ledger digest to a session on the new one at its next wake.
export function CoordinatorModel({
  running,
  ranModel = null,
  configured,
}: {
  running: CoordinatorSetting | null;
  // The model the running session reported; null before its first turn ends.
  ranModel?: string | null;
  configured: CoordinatorSetting;
}) {
  const { project, archived, signing, setSigning, passkey } = useWorkspace();
  const say = useStatus();
  const cache = useQueryClient();
  const { data } = useQuery(modelsQuery);
  const [agent, setAgent] = useState(configured.agent);
  const [model, setModel] = useState(configured.model ?? "");
  const [effort, setEffort] = useState(configured.effort ?? "");
  const [saving, setSaving] = useState(false);
  const pending = running !== null && !sameSetting(running, configured);
  const current = modelParts(running ?? configured, data, running === null ? null : ranModel);
  const dirty = !sameSetting({ agent, model: model || null, effort: effort || null }, configured);
  const options = data?.agents.find((a) => a.agent === agent);
  const fallback = options?.default.model
    ? [
        options.models.find((m) => m.id === options.default.model)?.label ?? options.default.model,
        options.default.effort,
      ]
        .filter(Boolean)
        .join("・")
    : null;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (archived || signing || saving || passkey.current) return;
    const controller = new AbortController();
    passkey.current = controller;
    setSigning(true);
    setSaving(true);
    say("passkey で確かめています…", "progress");
    const base = projectBase(project);
    try {
      const credential = await sign(
        `${base}/coordinator-challenge`,
        { agent, model: model.trim(), effort },
        controller.signal,
      );
      const next = await api<CoordinatorSetting>(`${base}/coordinator`, { credential });
      say(
        running === null
          ? `調整役を ${coordinatorLabel(next, data)} にしました`
          : `調整役を ${coordinatorLabel(next, data)} に切り替えます。次に調整役が動くときに引き継ぎます`,
        "ok",
      );
      (event.target as HTMLFormElement).closest("details")?.removeAttribute("open");
    } catch (error) {
      say(actionError("切り替えられなかった　", error), "error");
    } finally {
      passkey.current = null;
      setSigning(false);
      await cache.invalidateQueries({ queryKey: projectKey(project) });
      setSaving(false);
    }
  };
  return (
    <details className="coord-model">
      <summary title="調整役のエージェント・モデル・effort を切り替える">
        <span className="badge min-h-8 flex-wrap bg-[var(--accent-bg)] text-[var(--accent-fg)]">
          <span className="wrap-anywhere">{current.name}</span>
          {!current.folded && (
            <span className="ml-1 border-l pl-2">effort {effortText(current)}</span>
          )}
        </span>
        {pending && (
          <span className="badge badge-subtle coord-model-next wrap-anywhere">
            次から {coordinatorLabel(configured, data)}
          </span>
        )}
      </summary>
      <form className="coord-model-form" data-dirty={dirty} onSubmit={submit}>
        <label>
          エージェント
          <select
            value={agent}
            disabled={archived}
            onChange={(e) => {
              setAgent(e.target.value);
              setModel("");
              setEffort("");
            }}
          >
            {COORDINATOR_AGENTS.map((a) => (
              <option key={a}>{a}</option>
            ))}
          </select>
        </label>
        <label>
          モデル
          <select value={model} disabled={archived} onChange={(e) => setModel(e.target.value)}>
            <option value="">既定{fallback ? `（${fallback}）` : ""}</option>
            {model !== "" && !options?.models.some((m) => m.id === model) && (
              <option value={model}>{model}</option>
            )}
            {options?.models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.id === m.label ? m.id : `${m.id}（${m.label}）`}
              </option>
            ))}
          </select>
        </label>
        {(options?.efforts.length ?? 0) > 0 && (
          <label>
            effort
            <select value={effort} disabled={archived} onChange={(e) => setEffort(e.target.value)}>
              <option value="">既定</option>
              {options!.efforts.map((e) => (
                <option key={e}>{e}</option>
              ))}
            </select>
          </label>
        )}
        <p className="small muted">
          {running === null
            ? "調整役が最初に動くときから、このモデルを使います。"
            : "次に調整役が動くときに、これまでの要約を引き継ぎます。変更は会話に記録されます。"}
        </p>
        <Button
          type="submit"
          variant="primary"
          size="sm"
          pending={saving ? "切り替え中…" : undefined}
          disabled={archived || signing || !dirty}
        >
          切り替える
        </Button>
      </form>
    </details>
  );
}
