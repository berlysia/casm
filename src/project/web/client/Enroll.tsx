import { KeyRound } from "lucide-react";
import { useState } from "react";
import type { EnrollOptionsResponse } from "../types.ts";
import { Shell, useStatus } from "./Shell.tsx";
import { api, errorText, unsupportedPasskey } from "./data.ts";
import { registrationCredential, registrationOptions } from "./model/webauthn.ts";
import { Button, CopyCommandButton, buttonVariants } from "./ui/index.tsx";

type Registered = { name: string; id: string };
export function Enroll({ token }: { token: string }) {
  const [registered, setRegistered] = useState<Registered | null>(null);
  return (
    <Shell enroll home={registered ? "/#/" : "/"}>
      <div className="max-w-xl mx-auto py-4">
        <EnrollForm token={token} registered={registered} onSuccess={setRegistered} />
      </div>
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
    if (busy) return;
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
      <div className="space-y-4">
        <h1>passkey の登録が完了しました</h1>
        <div className="notice notice-ok">
          <p className="guide-body">「{registered.name}」を登録しました</p>
        </div>
        <a href="/#/" className={buttonVariants({ variant: "primary", size: "md" })}>
          プロジェクト一覧へ戻る
        </a>
      </div>
    );
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <KeyRound className="size-5 text-[var(--accent-fg)]" aria-hidden="true" />
        <h1 className="m-0">passkey の登録</h1>
      </div>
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
            <Button
              variant="primary"
              size="md"
              pending={busy ? "登録中…" : undefined}
              onClick={register}
            >
              <KeyRound className="size-4" aria-hidden="true" />
              <span>passkey を作る</span>
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="notice notice-warn space-y-2">
            <p className="guide-title">登録トークンが見つかりません</p>
            <p className="guide-body small">
              URL の末尾にトークンが付いていません。hub 端末で以下のコマンドを実行し、表示された URL
              をそのまま開いてください。
            </p>
            <CopyCommandButton command="casm web enroll" />
          </div>
          <a href="/" className={buttonVariants({ variant: "secondary", size: "md" })}>
            プロジェクト一覧へ戻る
          </a>
        </div>
      )}
    </div>
  );
}
