// The system menu's "通知" section: turns Web Push on or off for this device. On iOS the window
// must be opened from the Home Screen before the browser offers push at all, so it says so.
import { Bell, BellOff, Send } from "lucide-react";
import { useEffect, useState } from "react";
import { api, errorText, HttpError } from "./data.ts";
import { Badge, Button } from "./ui/index.tsx";

type PushState = "checking" | "unsupported" | "home-screen" | "denied" | "off" | "on";

function apple(): boolean {
  return (
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}
function standalone(): boolean {
  return (
    window.matchMedia?.("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}
function supported(): boolean {
  return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

async function currentSubscription(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration("/");
  return (await registration?.pushManager.getSubscription()) ?? null;
}

function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const text = atob(base64url.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(new ArrayBuffer(text.length));
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
  return bytes;
}

async function applicationKey(): Promise<Uint8Array<ArrayBuffer>> {
  const { publicKey } = await api<{ publicKey: string }>("/api/push");
  return keyBytes(publicKey);
}

function matchesKey(subscription: PushSubscription, key: Uint8Array): boolean {
  const stored = subscription.options.applicationServerKey;
  if (!stored || stored.byteLength !== key.length) return false;
  const bytes = new Uint8Array(stored);
  return key.every((byte, index) => byte === bytes[index]);
}

async function unregister(subscription: PushSubscription): Promise<void> {
  await api("/api/push/unsubscribe", { endpoint: subscription.endpoint });
  await subscription.unsubscribe();
}

// The server keeps the device's keys; sending them again also restores a forgotten device.
async function register(subscription: PushSubscription): Promise<void> {
  const { endpoint, keys } = subscription.toJSON();
  await api("/api/push/subscribe", { endpoint, keys });
}

const MESSAGES: Record<Exclude<PushState, "checking" | "on" | "off">, string> = {
  "home-screen":
    "iPhone では、共有メニューの「ホーム画面に追加」で置いた casm から開くと、通知を受け取れます。",
  unsupported: "このブラウザは通知を受け取れません。",
  denied: "この端末で通知が拒否されています。端末の設定で casm の通知を許可してください。",
};

export function PushSettings() {
  const [state, setState] = useState<PushState>("checking");
  const [pending, setPending] = useState<string>();
  const [message, setMessage] = useState<{ text: string; error?: boolean }>();

  useEffect(() => {
    let live = true;
    const settle = (next: PushState) => live && setState(next);
    if (!supported()) settle(apple() && !standalone() ? "home-screen" : "unsupported");
    else if (Notification.permission === "denied") settle("denied");
    else
      currentSubscription()
        .then(async (subscription) => {
          if (!subscription || Notification.permission !== "granted") return settle("off");
          if (!matchesKey(subscription, await applicationKey())) return settle("off");
          await register(subscription);
          settle("on");
        })
        .catch(() => settle("off"));
    return () => {
      live = false;
    };
  }, []);

  async function run(label: string, action: () => Promise<string>) {
    if (pending) return;
    setPending(label);
    setMessage(undefined);
    try {
      setMessage({ text: await action() });
    } catch (error) {
      setMessage({ text: errorText(error), error: true });
    } finally {
      setPending(undefined);
    }
  }

  const enable = () =>
    run("設定中…", async () => {
      // iOS asks only while handling the tap, so the permission comes before any other wait.
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setState(permission === "denied" ? "denied" : "off");
        throw new Error("通知が許可されませんでした");
      }
      await navigator.serviceWorker.register("/sw.js", { scope: "/" });
      const registration = await navigator.serviceWorker.ready;
      const key = await applicationKey();
      let subscription = await registration.pushManager.getSubscription();
      if (subscription && !matchesKey(subscription, key)) {
        await unregister(subscription);
        subscription = null;
      }
      subscription ??= await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: key,
      });
      await register(subscription);
      setState("on");
      return "この端末に通知が届くようになりました";
    });

  const disable = () =>
    run("止めています…", async () => {
      const subscription = await currentSubscription();
      if (subscription) await unregister(subscription);
      setState("off");
      return "この端末への通知を止めました";
    });

  const test = () =>
    run("送信中…", async () => {
      const subscription = await currentSubscription();
      if (!subscription) {
        setState("off");
        throw new Error("この端末の通知は登録されていません");
      }
      try {
        await api("/api/push/test", { endpoint: subscription.endpoint });
      } catch (error) {
        if (error instanceof HttpError && error.status === 400) setState("off");
        throw error;
      }
      return "テスト通知を送りました";
    });

  return (
    <section className="pt-2 border-t border-[var(--border)] space-y-1.5" aria-label="通知">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-bold tracking-wide text-[var(--muted)]">通知</span>
        {state === "on" && <Badge tone="green">この端末で受け取る</Badge>}
        {state === "off" && <Badge tone="subtle">オフ</Badge>}
      </div>
      <p className="m-0 text-[11px] text-[var(--muted)]">
        あなたが答える・承認するまで止まるものだけを知らせます（カード、調整役が確認した納品の承認、停止、失敗、SSH 鍵の解錠）。カード以外は 2 分続いたときだけ届きます。本文は、することと題の先頭とプロジェクト名だけです。
      </p>
      {state === "checking" && (
        <p className="m-0 text-xs text-[var(--muted)]">通知の状態を確かめています…</p>
      )}
      {(state === "home-screen" || state === "unsupported" || state === "denied") && (
        <p className="m-0 rounded-lg border border-[var(--border)] bg-[var(--bg-subtle)] px-2.5 py-2 text-xs">
          {MESSAGES[state]}
        </p>
      )}
      {state === "off" && (
        <Button
          size="xs"
          variant="primary"
          className="w-full"
          disabled={!!pending}
          pending={pending}
          onClick={enable}
        >
          <Bell className="size-3" aria-hidden="true" />
          この端末で通知を受け取る
        </Button>
      )}
      {state === "on" && (
        <div className="grid grid-cols-2 gap-1.5">
          <Button size="xs" variant="secondary" disabled={!!pending} onClick={test}>
            <Send className="size-3" aria-hidden="true" />
            テスト通知
          </Button>
          <Button size="xs" variant="secondary" disabled={!!pending} onClick={disable}>
            <BellOff className="size-3" aria-hidden="true" />
            止める
          </Button>
        </div>
      )}
      {message && (
        <p
          role={message.error ? "alert" : "status"}
          className={
            message.error
              ? "m-0 break-words text-xs text-[var(--red)]"
              : "m-0 text-xs font-semibold"
          }
        >
          {message.error && !/[ぁ-んァ-ヶ一-龠]/.test(message.text)
            ? "通知を設定できませんでした　" + message.text
            : message.text}
        </p>
      )}
    </section>
  );
}
