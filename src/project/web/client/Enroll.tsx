import { useState } from "react";
import type { EnrollOptionsResponse } from "../types.ts";
import { api, errorText, unsupportedPasskey } from "./data.ts";
import { registrationCredential, registrationOptions } from "./model/webauthn.ts";
import { Shell, useStatus } from "./Shell.tsx";

type Registered = { name: string; id: string };
export function Enroll({ token }: { token: string }) {
  const [registered, setRegistered] = useState<Registered | null>(null);
  return (
    <Shell enroll home={registered ? "/#/" : "/"}>
      <EnrollForm token={token} registered={registered} onSuccess={setRegistered} />
    </Shell>
  );
}
function EnrollForm({
  token,
  registered,
  onSuccess,
}: {
  token: string;
  registered: Registered | null;
  onSuccess: (value: Registered) => void;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const say = useStatus();
  async function register() {
    setBusy(true);
    try {
      if (!navigator.credentials) throw new Error(unsupportedPasskey);
      const options = await api<EnrollOptionsResponse>("/api/enroll/options", { token });
      const key = await navigator.credentials.create({ publicKey: registrationOptions(options) });
      if (
        !(key instanceof PublicKeyCredential) ||
        !(key.response instanceof AuthenticatorAttestationResponse)
      )
        throw new Error("passkey を登録できませんでした");
      const result = await api<Registered>("/api/enroll", {
        token,
        name,
        credential: registrationCredential({ id: key.id, response: key.response }),
      });
      history.replaceState(null, "", "/");
      onSuccess(result);
      say(`passkey を登録しました　${result.name}（${result.id.slice(0, 12)}…）`, "ok");
    } catch (error) {
      say(`登録できなかった　${errorText(error)}`, "error");
    } finally {
      setBusy(false);
    }
  }
  if (registered)
    return (
      <>
        <h1>passkey の登録が完了しました</h1>
        <div className="notice notice-ok">
          <p className="guide-body">「{registered.name}」を登録しました</p>
        </div>
        <a href="/#/" className="btn-link btn-primary">
          プロジェクト一覧へ戻る
        </a>
      </>
    );
  return (
    <>
      <h1>passkey の登録</h1>
      {token ? (
        <div className="panel">
          <div className="composer">
            <input
              type="text"
              placeholder="この端末の名前（iPhone、MacBook など）"
              value={name}
              disabled={busy}
              onChange={(e) => setName(e.target.value)}
            />
            <button type="button" className="btn-primary" disabled={busy} onClick={register}>
              {busy ? "登録中…" : "passkey を作る"}
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="notice notice-warn">
            <p className="guide-title">登録トークンが見つかりません</p>
            <p className="guide-body small">
              URL の末尾にトークンが付いていません。hub 端末で <code>casm web enroll</code>{" "}
              を実行し、表示された URL をそのまま開いてください。
            </p>
          </div>
          <a href="/" className="btn-link btn-secondary">
            プロジェクト一覧へ戻る
          </a>
        </>
      )}
    </>
  );
}
