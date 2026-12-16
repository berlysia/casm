// An approval reaches the person only once nothing but their judgement is left: the independent
// check of held work has reported (or was skipped), and the host check passed on the head they
// would approve, with its picture on the shelf when the check takes screenshots.
// Until then the item waits in the list's "preparing" line; one that has sat there long shows
// why. Work that read outside sources is checked only after approval, so that wait hides nothing.
import { independentReview, independentReviewLabel } from "./independent-review.ts";
import type { Event, ProjectConfig } from "./store.ts";
import type { DecisionsResponse, Preparing, ThreadView } from "./types.ts";
import {
  needsVerifyApproval,
  verifiedFor,
  verifyConfig,
  verifyOf,
  verifyWaitOf,
} from "./verify.ts";

export const STALLED_MS = 30 * 60_000;

// Why the approval is not the person's to make yet, or null when it is.
export function unprepared(events: Event[], view: ThreadView, config: ProjectConfig) {
  const review = independentReview(events, view);
  if (review?.state === "missing" || review?.state === "requested")
    return independentReviewLabel(review);
  const verify = verifyConfig(config);
  if (!verify) return null;
  // The hub checks these on the host only after approval, with or without a skip record yet.
  if (needsVerifyApproval(view, config, events)) return null;
  const head = view.delivery?.head;
  if (!head) return null;
  const check = verifyOf(events, view.thread);
  if (check?.state === "skipped" && check.commit === head) return null;
  if (verifiedFor(events, view.thread, head, config)) {
    if (!verify.screenshot) return null;
    // A passing check with screenshots puts its picture on the shelf in the same write.
    const started = events.findLast((e) => e.kind === "verify.started" && e.about === view.thread);
    const shot = events.some(
      (e) => e.kind === "file.put" && e.thread === view.thread && e.started === started?.seq,
    );
    return shot ? null : "検査で撮影した画像が保存されていません";
  }
  if (verifyWaitOf(events, view.thread)) return "ホスト検査の順番待ちです";
  if (check?.commit === head && check.state === "running") return "ホスト検査を実行中です";
  if (check?.commit === head && check.state === "failed")
    return "ホスト検査に失敗しました" + (check.reason ? "（" + check.reason + "）" : "");
  return "最新の作業ブランチのホスト検査を待っています";
}

function lastActivity(events: Event[], thread: string) {
  return events.findLast((e) => e.thread === thread || e.about === thread)?.at ?? null;
}

export function holdUnprepared(
  result: DecisionsResponse,
  events: Event[],
  views: ThreadView[],
  config: ProjectConfig,
  now = Date.now(),
): DecisionsResponse {
  const byThread = new Map(views.map((view) => [view.thread, view]));
  const preparing: Preparing[] = [];
  const items = result.items.filter((item) => {
    if (item.kind !== "delivery" || item.recheck || item.stage !== "review" || !item.thread)
      return true;
    const view = byThread.get(item.thread);
    const reason = view && unprepared(events, view, config);
    if (!reason) return true;
    const since = lastActivity(events, item.thread);
    preparing.push({
      thread: item.thread,
      title: item.title,
      reason,
      since,
      stalled: !!since && now - Date.parse(since) >= STALLED_MS,
    });
    return false;
  });
  if (!preparing.length) return result;
  const counts = { ...result.counts, preparing: preparing.length };
  counts.delivery -= preparing.length;
  counts.total -= preparing.length;
  return { ...result, items, counts, preparing };
}
