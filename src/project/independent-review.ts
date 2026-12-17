// An independent check for held work: another agent reads and tries the diff before the person
// approves. The hub only shows whether one is arranged; it does not stop the approval.
import { COORD, type Event } from "./store.ts";
import type { ThreadView } from "./types.ts";

const TEST = /(?:^|\/)(?:__tests__|tests?)(?:\/|$)|\.(?:spec|test)\.[^/]+$/i;
// Plain text is left out: it is as often data or fixtures as prose.
const DOC = /(?:^|\/)docs?\/|\.(?:md|mdx|markdown|rst|adoc)$/i;

// A diff that touches only documents and tests needs no independent check.
export function docsOrTestsOnly(paths: string[]): boolean {
  const changed = paths.filter((path) => path !== "");
  return changed.length > 0 && changed.every((path) => TEST.test(path) || DOC.test(path));
}

export type IndependentReview =
  | { state: "skipped" }
  | { state: "missing" }
  | { state: "requested"; by: string[] }
  | { state: "reviewed"; by: string[] };

// Only held work that reported ready is judged. A review is a thread requested with work "review"
// that waits on this one with after; it counts once it has reported or closed.
export function independentReview(events: Event[], view: ThreadView): IndependentReview | null {
  if (view.unchanged || !view.deliveryHold || view.state !== "review_ready") return null;
  // The hub marks the ready report of this turn after reading the diff against the target.
  const report = events.findLast(
    (e) =>
      e.kind === "report" &&
      e.thread === COORD &&
      e.about === view.thread &&
      e.state === "review_ready" &&
      e.casmId === view.casmId &&
      e.turn === view.turns,
  );
  if (report?.docsOnly === true) return { state: "skipped" };
  const requests = new Set(
    events
      .filter(
        (e) =>
          e.kind === "thread.requested" &&
          e.workKind === "review" &&
          Array.isArray(e.after) &&
          (e.after as unknown[]).includes(view.thread),
      )
      .map((e) => e.seq),
  );
  if (!requests.size) return { state: "missing" };
  const reviewers = events
    .filter(
      (e) =>
        e.kind === "thread.created" &&
        typeof e.requestSeq === "number" &&
        requests.has(e.requestSeq) &&
        typeof e.thread === "string",
    )
    .map((e) => e.thread as string);
  const finished = reviewers.filter((thread) =>
    events.some(
      (e) =>
        (e.kind === "report" &&
          e.about === thread &&
          (e.state === "review_ready" || e.state === "done")) ||
        (e.kind === "thread.closed" && e.thread === thread),
    ),
  );
  if (finished.length) return { state: "reviewed", by: finished };
  return { state: "requested", by: reviewers };
}

export function independentReviewLabel(review: IndependentReview): string {
  switch (review.state) {
    case "skipped":
      return "独立した点検は省略（差分が文書とテストだけ）";
    case "missing":
      return "独立した点検が未手配";
    case "requested": {
      const by = review.by.length ? "（" + review.by.join("・") + "）" : "";
      return "独立した点検の結果待ち" + by;
    }
    case "reviewed":
      return "独立した点検あり（" + review.by.join("・") + "）";
  }
}
