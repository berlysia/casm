import type { CoordinatorSetting, ModelsResponse } from "../../types.ts";

export type ModelParts = {
  // "codex · 既定（GPT-6.3-Astra・medium）", "agy · gemini-4-neon-high", "claude · 既定のモデル".
  name: string;
  // The effort casm passed; null when it passed none.
  effort: string | null;
  // With no effort passed: the one the CLI runs, when it says (codex names one per model).
  defaultEffort: string | null;
  // The default effort is already inside name's 「既定（…）」, so nothing more is said of it.
  folded: boolean;
};

// With no model, casm passed none and the CLI chose: the window names the model the session ran
// (ran), else what the CLI or its settings call the default, else only that the CLI chose. Nothing
// is guessed: an unknown name or effort stays "既定".
export function modelParts(
  setting: CoordinatorSetting,
  models?: ModelsResponse,
  ran: string | null = null,
): ModelParts {
  const catalog = models?.agents.find((a) => a.agent === setting.agent);
  const fallback = catalog?.default;
  const id = setting.model ?? ran ?? fallback?.model ?? null;
  const choice = id === null ? undefined : catalog?.models.find((m) => m.id === id);
  // The CLI's default effort belongs to its default model; another model has its own, if listed.
  const defaultEffort =
    setting.effort !== null || id === null
      ? null
      : (choice?.effort ??
        (setting.model === null && id === fallback?.model ? fallback?.effort : null) ??
        null);
  const join = (model: string) => [setting.agent, model].filter(Boolean).join(" · ");
  if (setting.model !== null)
    return { name: join(setting.model), effort: setting.effort, defaultEffort, folded: false };
  if (id === null)
    return { name: join("既定のモデル"), effort: setting.effort, defaultEffort, folded: false };
  const inside = [choice?.label ?? id, defaultEffort].filter(Boolean).join("・");
  return {
    name: join(`既定（${inside}）`),
    effort: setting.effort,
    defaultEffort,
    folded: defaultEffort !== null,
  };
}

// The effort after the model: casm's choice, or what the CLI runs ("既定（medium）"), or "既定".
export function effortText({ effort, defaultEffort }: ModelParts): string {
  return effort ?? (defaultEffort === null ? "既定" : `既定（${defaultEffort}）`);
}

export function modelLabel(
  setting: CoordinatorSetting,
  models?: ModelsResponse,
  ran: string | null = null,
): string {
  const { name, effort } = modelParts(setting, models, ran);
  return effort ? `${name} · ${effort}` : name;
}

export function coordinatorLabel(
  setting: CoordinatorSetting,
  models?: ModelsResponse,
  ran: string | null = null,
): string {
  const parts = modelParts(setting, models, ran);
  if (parts.effort !== null) return `${parts.name} · ${parts.effort}`;
  return parts.folded ? parts.name : `${parts.name} · effort ${effortText(parts)}`;
}

export function sameSetting(a: CoordinatorSetting, b: CoordinatorSetting): boolean {
  return a.agent === b.agent && a.model === b.model && a.effort === b.effort;
}
