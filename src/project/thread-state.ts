import type { ThreadState } from "./derive.ts";

// Threads awaiting the person come first, followed by active and finished work.
export const STATE_LABELS: Record<ThreadState, string> = {
  blocked: "回答待ち",
  review_ready: "確認待ち",
  failed: "失敗",
  paused: "一時停止",
  working: "作業中",
  waiting: "依存待ち",
  idle: "待機中",
  done: "完了",
};
