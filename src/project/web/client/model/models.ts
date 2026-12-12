import type { CoordinatorSetting, ModelsResponse } from "../../types.ts";

// "agy · gemini-4-neon-high · high". With no model casm passed none, so the CLI's default is named
// from its settings ("（既定）"), or the label says only that the CLI chose.
export function modelParts(setting: CoordinatorSetting, models?: ModelsResponse) {
  const fallback = models?.agents.find((a) => a.agent === setting.agent)?.default;
  const model = setting.model ?? (fallback?.model ? `${fallback.model}（既定）` : "既定のモデル");
  const effort = setting.effort ?? (setting.model === null ? (fallback?.effort ?? null) : null);
  return { name: [setting.agent, model].filter(Boolean).join(" · "), effort };
}

export function modelLabel(setting: CoordinatorSetting, models?: ModelsResponse): string {
  const { name, effort } = modelParts(setting, models);
  return effort ? `${name} · ${effort}` : name;
}

export function coordinatorLabel(setting: CoordinatorSetting, models?: ModelsResponse): string {
  const { name, effort } = modelParts(setting, models);
  return `${name} · ${effort ?? "effort 既定"}`;
}

export function sameSetting(a: CoordinatorSetting, b: CoordinatorSetting): boolean {
  return a.agent === b.agent && a.model === b.model && a.effort === b.effort;
}
