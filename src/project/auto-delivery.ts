// Work the hub takes in on its own reads as such everywhere the person looks: the web's
// conversation, thread list and attention counts, and the CLI's inbox and thread list.
// The decision list (decisionsOf + holdUnprepared) stays the one judgement of what needs the
// person. This only names what the rest is waiting for; it never decides what may be delivered.
import { holdUnprepared, unprepared } from "./decision-ready.ts";
import {
  approvalReason,
  automaticBlock,
  awaitsRecheck,
  decisionPolicy,
  decisionsOf,
  deliveryGate,
} from "./derive.ts";
import type { DecisionPolicy } from "./derive.ts";
import { pendingInputReason } from "./delivery-state.ts";
import { hubRuntime } from "./runtime.ts";
import type { Event, ProjectConfig } from "./store.ts";
import {
  MISSING_UI_IMAGE_REASONS,
  READ_ONLY_CONFLICT,
  type DecisionsResponse,
  type ThreadView,
} from "./types.ts";
import { verifyOf, verifyWaitOf } from "./verify.ts";

const CHECKS = new Set(["最新コミットの verify が通過していません", ...MISSING_UI_IMAGE_REASONS]);
// Why the hub left a conflict unexpanded (delivery.ts, delivery.deferred).
const CONFLICT_WAIT = "衝突の自動展開が上限に達したため、調整役の判断を待っています";
const WAITS: Record<string, string> = {
  [CONFLICT_WAIT]: "調整役の判断待ち",
  [READ_ONLY_CONFLICT]: "調整役の判断待ち",
  "未配達の入力があるため、届いてから衝突を展開します": "入力の配達待ち",
  "確認待ちのカードがあるため、確認されてから衝突を展開します": "カードの確認待ち",
  [pendingInputReason]: "入力の配達待ち",
  未回答のカードがあります: "質問の回答待ち",
  推奨で進めたカードが未確認です: "カードの確認待ち",
  スレッドの作業完了を待っています: "作業の完了待ち",
  納品案が変わりました: "納品案の更新待ち",
  "verify を実行中です": "検査中",
  "最新コミットの verify が通過していません": "検査待ち",
  ...Object.fromEntries(MISSING_UI_IMAGE_REASONS.map((reason) => [reason, "撮影待ち"])),
};

export function autoDeliveryLabel(wait: string) {
  return "自動取り込み待ち（" + wait + "）";
}

// The reason of a deferral still standing: one the thread's next turn or delivery step replaces.
function deferredReason(events: Event[], thread: string) {
  const last = events.findLast(
    (e) =>
      e.thread === thread &&
      ["delivery.deferred", "turn.finished", "delivery.progress", "delivery.approved"].includes(
        e.kind,
      ),
  );
  return last?.kind === "delivery.deferred" ? String(last.reason) : undefined;
}

// What an automatic delivery waits for, in a few words.
function waitOf(
  events: Event[],
  view: ThreadView,
  config: ProjectConfig,
  gate?: Record<string, unknown>,
) {
  if (view.state !== "review_ready") return "作業の完了待ち";
  // A card or an input the hub has yet to hand over holds it before any gate is written.
  const block = automaticBlock(view);
  if (block) return WAITS[block] ?? "準備待ち";
  const deferred = deferredReason(events, view.thread);
  if (deferred) return WAITS[deferred] ?? "準備待ち";
  const check = verifyOf(events, view.thread);
  if (check?.state === "running" && check.commit === view.delivery?.head) return "検査中";
  if (verifyWaitOf(events, view.thread)) return "検査の順番待ち";
  const reason = String(gate?.reason);
  // A check that already passed, picture included, leaves only the hub's next pass.
  if (!gate || (CHECKS.has(reason) && !unprepared(events, view, config)))
    return "取り込みの順番待ち";
  return WAITS[reason] ?? "準備待ち";
}

// The thread's wait, or undefined when its delivery is the person's to approve or not automatic.
export function automaticWait(
  events: Event[],
  view: ThreadView,
  policy: DecisionPolicy,
  decisions: DecisionsResponse,
  config: ProjectConfig,
): string | undefined {
  const { delivery, thread } = view;
  if (
    policy.delivery.mode !== "auto" ||
    policy.authorized === false ||
    view.role !== "thread" ||
    // The hub refuses these; until it says so, they are not certain to go in on their own.
    !view.casmId ||
    !view.handle ||
    !view.branch ||
    view.deliveryHold ||
    delivery?.owner !== "人" ||
    delivery.stage !== "review" ||
    delivery.recheck
  )
    return;
  if (decisions.items.some((item) => item.thread === thread && item.kind !== "ask")) return;
  if (decisions.preparing?.some((item) => item.thread === thread)) return;
  const gate = deliveryGate(events, thread, view.undelivered.length > 0);
  // Covers what a reviewed delivery would show, for threads the coordinator has not reviewed.
  if (approvalReason(view, policy, gate)) return;
  return waitOf(events, view, config, gate);
}

export function readyDecisions(
  events: Event[],
  views: ThreadView[],
  config: ProjectConfig,
  ssh: Parameters<typeof decisionsOf>[3] = null,
  pending?: Parameters<typeof decisionsOf>[4],
): DecisionsResponse {
  return holdUnprepared(
    decisionsOf(events, views, decisionPolicy(config, events), ssh, pending),
    events,
    views,
    config,
  );
}

// The decision list as the web serves it, with the hub's SSH wait, for the CLI's views.
export function projectDecisions(
  dir: string,
  project: string,
  events: Event[],
  views: ThreadView[],
  config: ProjectConfig,
) {
  const wait = hubRuntime(dir)?.sshWait;
  return readyDecisions(
    events,
    views,
    config,
    wait?.state.locked
      ? { operations: wait.operations[project] ?? [], command: wait.state.command }
      : null,
  );
}

// A recheck stays only where the decision list shows it (awaitsRecheck), in every view.
export function settleRechecks(events: Event[], views: ThreadView[], config: ProjectConfig) {
  const policy = decisionPolicy(config, events);
  for (const view of views)
    if (
      view.delivery?.recheck &&
      !awaitsRecheck(view, policy, deliveryGate(events, view.thread, view.undelivered.length > 0))
    )
      delete view.delivery.recheck;
  return views;
}

export function markProjectDeliveries(
  dir: string,
  project: string,
  events: Event[],
  views: ThreadView[],
  config: ProjectConfig,
) {
  settleRechecks(events, views, config);
  if (config.archivedAt) return views;
  return markAutomaticDeliveries(
    events,
    views,
    config,
    projectDecisions(dir, project, events, views, config),
  );
}

// Relabels, in place, the deliveries the hub will take in without the person.
export function markAutomaticDeliveries(
  events: Event[],
  views: ThreadView[],
  config: ProjectConfig,
  decisions: DecisionsResponse = readyDecisions(events, views, config),
) {
  settleRechecks(events, views, config);
  const policy = decisionPolicy(config, events);
  for (const view of views) {
    const wait = view.delivery && automaticWait(events, view, policy, decisions, config);
    if (!wait) continue;
    view.delivery!.auto = wait;
    view.delivery!.label = autoDeliveryLabel(wait);
  }
  return views;
}
