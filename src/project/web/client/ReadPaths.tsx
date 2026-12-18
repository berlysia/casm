import { useState } from "react";
import { api, sign } from "./data.ts";
import { useDecisionAction } from "./decision-data.ts";
import { projectBase } from "./model/routes.ts";
import { Button } from "./ui/index.tsx";

type Listing = {
  paths: { alias: string; path: string; expiresAt: number | null }[];
  revision: number;
};

export function ReadPaths({ project, readOnly }: { project: string; readOnly: boolean }) {
  // Keep the signed listing local to this page, outside the shared query cache.
  const [listing, setListing] = useState<Listing>();
  const { pending, error, run } = useDecisionAction(project, String(readOnly));
  const url = projectBase(project) + "/read-paths";
  function submit(action: "list" | "set" | "remove", input = {}, form?: HTMLFormElement) {
    void run(action, async (signal) => {
      const revision = action === "list" ? undefined : listing?.revision;
      const credential = await sign(url + "-challenge", { action, revision, ...input }, signal);
      signal.throwIfAborted();
      const result = await api<Listing>(url, { credential });
      signal.throwIfAborted();
      setListing(result);
      form?.reset();
    });
  }
  return (
    <form
      className="decision-sheet read-paths"
      onSubmit={(event) => {
        event.preventDefault();
        if (readOnly || pending) return;
        const data = new FormData(event.currentTarget);
        submit(
          "set",
          {
            alias: data.get("alias"),
            path: data.get("path"),
            expiresAt: Date.parse(String(data.get("expiry"))),
          },
          event.currentTarget,
        );
      }}
    >
      <fieldset disabled={!!pending}>
        <legend>資料の読み取り許可枠</legend>
        <p>調整役は、登録したディレクトリ内の資料を選んでスレッドに渡せます。</p>
        <Button onClick={() => submit("list")}>passkey で一覧を表示</Button>
        {listing?.paths.length === 0 && <p>登録済みの許可枠はありません。</p>}
        {listing?.paths.map(({ alias, path, expiresAt }) => (
          <div key={alias} className="min-w-0 wrap-anywhere">
            <strong>{alias}</strong>　{path}
            <p>
              {expiresAt === null
                ? "旧設定・期限なし"
                : (expiresAt <= Date.now() ? "期限切れ　" : "期限　") +
                  new Date(expiresAt).toLocaleString()}
            </p>
            <Button
              variant="dangerSoft"
              size="sm"
              disabled={readOnly}
              onClick={() => submit("remove", { alias })}
            >
              passkey で {alias} を解除
            </Button>
          </div>
        ))}
      </fieldset>
      <fieldset disabled={readOnly || !!pending}>
        <legend>許可枠の登録</legend>
        <label>
          名前
          <input name="alias" required pattern="[a-z][a-z0-9_\-]{0,31}" placeholder="reports" />
        </label>
        <label>
          ディレクトリの絶対パス
          <input name="path" required placeholder="/Users/me/work/reports" />
        </label>
        <label>
          期限（この端末の時刻）
          <input name="expiry" required type="datetime-local" />
        </label>
        <p>同じ名前で登録すると、以前の許可枠で配布した資料は次の起動から渡されません。</p>
        <Button type="submit" variant="primary">
          passkey で登録
        </Button>
      </fieldset>
      {pending && <p role="status">passkey で確認中…</p>}
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
