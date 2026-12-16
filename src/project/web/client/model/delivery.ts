import { openCardsOf } from "./cards.ts";
import type {
  DecisionsResponse,
  DeliveryStatus,
  Resolution,
  ThreadView,
  VerifyView,
} from "../../../types.ts";

// The reviewer's words stay plain text in their own box; a reason the hub decided on its own
// still shows its boxes, marked as not written, so a missing account is visible.
export function resolutionScopes(
  resolution: Pick<Resolution, "reason" | "gained" | "lost" | "sources" | "used" | "reviewerFocus">,
) {
  const groups: { name: string; boxes: [string, string | undefined][] }[] = [];
  if (resolution.reason === "authority" || resolution.gained || resolution.lost)
    groups.push({
      name: "権限や操作の変化",
      boxes: [
        ["新しくできること", resolution.gained],
        ["できなくなること", resolution.lost],
      ],
    });
  if (resolution.reason === "external" || resolution.sources || resolution.used)
    groups.push({
      name: "外部参照の内容",
      boxes: [
        ["読んだ資料", resolution.sources],
        ["使った箇所", resolution.used],
      ],
    });
  // Stored comparisons used to flag any focus, including a question beside another pair.
  const missing = !resolution.reviewerFocus
    ? "点検役の記載なし"
    : groups.length > 1
      ? "この欄への記載なし"
      : "欄を分けた記載なし。上の注意点に点検役の説明があります";
  return { groups, missing };
}

export type HubDelivery = DeliveryStatus & { pending?: string };

export function canQueueAutomaticDelivery(view: ThreadView): boolean {
  return (
    !view.deliveryHold &&
    !view.delivery?.automation &&
    view.role === "thread" &&
    !!view.branch &&
    !!view.casmId &&
    !!view.handle &&
    view.state === "review_ready" &&
    // The hub never delivers on its own past an open question or input it has yet to hand over.
    !view.undelivered.length &&
    !openCardsOf(view).length &&
    view.delivery?.stage === "review" &&
    view.delivery.owner === "人" &&
    !view.delivery.reason
  );
}

// What the person sees for a delivery the hub takes in alone (DeliveryStatus.auto): one grey
// "自動で入ります（…）" wherever it shows, until the hub actually runs it or the person acts.
export function autoWaitOf(
  view: Pick<ThreadView, "delivery">,
  action?: string,
): string | undefined {
  const delivery = view.delivery;
  if (!delivery?.auto || delivery.recheck || delivery.automation?.state === "running" || action)
    return;
  return delivery.label;
}

export function automaticDelivery(
  view: ThreadView,
  checking: boolean,
  decisions: DecisionsResponse | undefined,
  verify: VerifyView["state"] | null | undefined,
): HubDelivery | undefined {
  const automation = view.delivery?.automation;
  if (automation) {
    if (automation.state !== "waiting") return;
    checking = false;
  } else if (!canQueueAutomaticDelivery(view)) return;
  // The inbox reports "review" before automatic approval as well as after a failed gate.
  // The decisions feed identifies threads the hub handed back to the person.
  const verifying = (!!automation || !!decisions) && verify === "running";
  const needsHuman = decisions?.items.some(
    (item) => item.thread === view.thread && item.kind !== "ask",
  );
  if (!automation && !checking && (!decisions || (needsHuman && !verifying))) return;
  return {
    ...(automation && { automation }),
    stage: "auto",
    owner: "hub",
    pending: checking
      ? "納品の状態を確認中…"
      : verifying
        ? "自動取り込みの検査中…"
        : "自動取り込み待ち…",
    label: checking
      ? "納品を進める担当を確認しています"
      : verifying
        ? "Hub が自動取り込みに向けて検査しています"
        : "Hub が自動取り込みを開始するまでお待ちください",
    next: "自動取り込みを進める",
    reason: null,
  };
}
