import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { PolicySettings } from "./decision-data.ts";
import { api, errorText, sign } from "./data.ts";
import { decisionQuery, useDecisionAction } from "./decision-data.ts";
import { projectBase } from "./model/routes.ts";
import { useStatus } from "./Shell.tsx";
import { Button } from "./ui/index.tsx";

export function DecisionPolicy({ project, readOnly }: { project: string; readOnly: boolean }) {
  const query = useQuery(decisionQuery<PolicySettings>(project, "policy"));
  if (query.isError) return <p role="alert">{errorText(query.error)}</p>;
  if (!query.data) return <p role="status">設定を読み込み中…</p>;
  return (
    <PolicyForm
      key={JSON.stringify(query.data)}
      project={project}
      saved={query.data}
      readOnly={readOnly}
    />
  );
}

function PolicyForm({
  project,
  saved,
  readOnly,
}: {
  project: string;
  saved: PolicySettings;
  readOnly: boolean;
}) {
  const cache = useQueryClient();
  const say = useStatus();
  const [spawn, setSpawn] = useState(saved.spawnPolicy);
  const [limit, setLimit] = useState(String(saved.autonomousSpawnLimit));
  const [turns, setTurns] = useState(String(saved.coordinatorTurns));
  const savedRoute = saved.delivery.route ?? "pr";
  const [route, setRoute] = useState(savedRoute);
  const [autoDelivery, setAutoDelivery] = useState(saved.delivery.mode === "auto");
  const { pending, error, run } = useDecisionAction(project, String(readOnly));
  const turnsChanged = Number(turns) !== saved.coordinatorTurns;
  const policy = {
    spawnPolicy: spawn,
    autonomousSpawnLimit: Number(limit),
    delivery: { mode: autoDelivery ? "auto" : "manual", route },
    ...(turnsChanged && { coordinatorTurns: Number(turns) }),
  };
  const changed =
    spawn !== saved.spawnPolicy ||
    policy.autonomousSpawnLimit !== saved.autonomousSpawnLimit ||
    turnsChanged ||
    route !== savedRoute ||
    policy.delivery.mode !== saved.delivery.mode;
  const positive = (value: number) => Number.isSafeInteger(value) && value >= 1;
  const valid = positive(policy.autonomousSpawnLimit) && (!turnsChanged || positive(Number(turns)));
  return (
    <form
      className="decision-sheet policy-form"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (readOnly || !changed || !valid) return;
        void run("save", async (signal) => {
          const base = projectBase(project);
          const credential = await sign(base + "/policy-challenge", policy, signal);
          signal.throwIfAborted();
          const result = await api<PolicySettings>(base + "/policy", { credential });
          say("自律ポリシーを保存しました", "ok");
          cache.setQueryData(decisionQuery<PolicySettings>(project, "policy").queryKey, result);
        });
      }}
    >
      <fieldset disabled={readOnly || !!pending}>
        <legend>スレッドの作成</legend>
        <label>
          作成時の承認
          <select
            value={spawn}
            onChange={(event) => setSpawn(event.target.value as PolicySettings["spawnPolicy"])}
          >
            <option value="auto">承認なしで作成</option>
            <option value="gate-tainted">外部資料を含む依頼だけ承認</option>
            <option value="manual">毎回承認</option>
          </select>
        </label>
        <label>
          連続で自動作成できるスレッド数の上限
          <input
            type="number"
            min="1"
            step="1"
            required
            value={limit}
            onChange={(event) => setLimit(event.target.value)}
          />
        </label>
      </fieldset>
      <fieldset disabled={readOnly || !!pending}>
        <legend>調整役の自動継続</legend>
        <label>
          人の発言なしに調整役を起動できる回数の上限
          <input
            type="number"
            min="1"
            step="1"
            required
            value={turns}
            onChange={(event) => setTurns(event.target.value)}
          />
        </label>
        <p>
          上限に達した調整役は、話しかけるまで止まります。スレッドごとにも同じ上限で数えるため、下げると伝言や自動差し戻しも早く止まることがあります。
        </p>
      </fieldset>
      <fieldset disabled={readOnly || !!pending}>
        <legend>納品</legend>
        <label>
          納品経路
          <select
            value={route}
            onChange={(event) => setRoute(event.target.value === "direct" ? "direct" : "pr")}
          >
            <option value="pr">PR を経由</option>
            <option value="direct">デフォルトブランチに直接 push</option>
          </select>
        </label>
        {route === "direct" && (
          <p>
            PR のチェックやレビューはありません。verify が未設定の場合、hub
            は検査を実行せずに納品します。
          </p>
        )}
        <label className="delivery-toggle">
          <input
            type="checkbox"
            checked={autoDelivery}
            onChange={(event) => setAutoDelivery(event.target.checked)}
          />
          条件を満たした納品案を自動で取り込む
        </label>
        <p>条件を満たさない納品案は、判断集中ビューで確認できます。</p>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      <Button
        type="submit"
        variant="primary"
        disabled={readOnly || !changed || !valid}
        pending={pending ? "passkey で確認中…" : undefined}
      >
        passkey で変更を保存
      </Button>
    </form>
  );
}
