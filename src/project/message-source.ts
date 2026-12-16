import type { Event } from "./types.ts";

// Only an explicit, attachment-free coordinator message may bypass the wake and delivery gates.
export function isNotice(e: Event) {
  return (
    e.kind === "message" &&
    e.origin === "agent" &&
    e.from === "coord" &&
    e.notice === true &&
    e.vouched !== true &&
    !e.attachments?.length &&
    e.readAction === undefined &&
    e.interrupt !== true
  );
}

// Show only a known tool name, never the session ID or untrusted text in a hub header.
const tools = new Map([
  ["codex", "Codex"],
  ["claude", "Claude Code"],
  ["claude-cloud", "Claude Cloud"],
  ["agy", "Antigravity"],
  ["opencode", "OpenCode"],
  ["grok", "Grok"],
]);

export function externalSender(from: unknown): string {
  const tool = typeof from === "string" ? tools.get(from.split(":", 1)[0]!) : undefined;
  return tool ? `外部エージェント（${tool}）` : "外部エージェント";
}

export const pendingAnswerNotice = "回答を受け付けました。スレッドへの配達待ちです。再回答は不要です。";

const pendingLabels: Record<string, string> = {
  "card.answered": "カードへの回答",
  "card.relayed": "カードへの回答の転送",
  "preview.finished": "撮影結果",
  "verify.finished": "検査結果",
  "verify.skipped": "検査の省略",
  "delivery.progress": "納品状況",
  "protocol.rejected": "送信内容の修正依頼",
  "thread.refused": "起票の見送り",
  "thread.closed": "スレッドの終了",
  "thread.handoff": "引き継ぎ",
  "coordination.check": "調整の依頼",
  "review.images.skipped": "画像の添付見送り",
  report: "作業報告",
  message: "メッセージ",
};

export function pendingPreview(event: Event) {
  const sender =
    event.origin === "human"
      ? "本人"
      : event.origin === "hub"
        ? "Hub"
        : event.from === "coord"
          ? "調整役"
          : typeof event.from === "string" && /^t-[0-9a-f]{8}$/.test(event.from)
            ? event.from
            : externalSender(event.from);
  const text = typeof event.text === "string" ? event.text.replace(/\s+/gu, " ").trim() : "";
  const chars = Array.from(text.slice(0, 82));
  const excerpt = chars.length > 40 ? chars.slice(0, 40).join("") + "…" : text;
  const date = new Date(event.at);
  const since = Number.isNaN(date.getTime())
    ? event.at
    : date.toLocaleString("ja-JP", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
  return `${since} から · ${sender} · ${excerpt ? "「" + excerpt + "」" : (pendingLabels[event.kind] ?? "連絡")}`;
}
