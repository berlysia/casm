import type { ChallengeResponse } from "../types.ts";
import { api, errorText, HttpError } from "./data.ts";

// Why a delivery plan cannot be shown yet, said beside the button instead of in a toast. The
// server's original words (a session handle, English) stay behind 詳細.
export type PlanProblem = { text: string; detail?: string; waiting: boolean };

const WAITS: Record<string, string> = {
  busy: "担当が作業中のため、まだ納品案を出せません。終わると押せます",
  verifying: "検査を実行中のため、まだ納品案を出せません。終わると押せます",
  delivering: "承認済みの納品を hub が進めています。終わるまで新しい納品案は出せません",
  resolving: "衝突の解消を待っているため、まだ納品案を出せません。担当が直すと押せます",
};

export function planProblem(error: unknown): PlanProblem {
  const wait = error instanceof HttpError ? error.wait : undefined;
  const text = wait ? WAITS[wait] : undefined;
  return text
    ? { text, detail: errorText(error), waiting: true }
    : { text: "納品案を表示できません", detail: errorText(error), waiting: false };
}

// A short wait clears by itself, so the button stays at 準備中… for a few tries first.
export const planRetry = { tries: 3, delay: 2000 };

export async function fetchPlan(
  path: string,
  onRetry: () => void,
  signal?: AbortSignal,
): Promise<ChallengeResponse> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await api<ChallengeResponse>(path, { verdict: "adopted", merge: true }, signal);
    } catch (error) {
      if (!(error instanceof HttpError && error.wait) || attempt >= planRetry.tries) throw error;
    }
    onRetry();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, planRetry.delay);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(signal.reason);
        },
        { once: true },
      );
    });
  }
}

export function PlanProblemNote({ problem }: { problem: PlanProblem | null | undefined }) {
  if (!problem) return null;
  return (
    <div className="plan-problem text-sm" role={problem.waiting ? "status" : "alert"}>
      <p className={problem.waiting ? "text-[var(--fg-secondary)]" : "text-[var(--red-fg)]"}>
        {problem.text}
      </p>
      {problem.detail && (
        <details>
          <summary>詳細</summary>
          <code className="[overflow-wrap:anywhere]">{problem.detail}</code>
        </details>
      )}
    </div>
  );
}
