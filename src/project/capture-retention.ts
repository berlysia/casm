import { createHash } from "node:crypto";
import { isMissing, readRecord } from "../state.ts";
import { eventBody } from "./body.ts";
import { cardsOf, decisionsOf, deriveAll, isOpen } from "./derive.ts";
import { checkedCapture, retiredShots, shelfPathOf } from "./files.ts";
import { appendEvents, policyOf, readConfig, readEvents, type Event } from "./store.ts";

const DAY = 86_400_000;
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export function retentionEnabled(events: Event[]) {
  const setting = events.findLast((e) => e.kind === "capture.retention");
  return setting?.origin === "human" && setting.assurance === "tty" && setting.enabled === true;
}

function capture(put: Event, index: Map<number, Event>) {
  const preview = put.preview !== undefined;
  const id = preview ? put.preview : put.started;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || id >= put.seq ||
      put.origin !== "hub" || !put.thread || !/^t-[a-f0-9]{8}$/.test(put.thread) ||
      typeof put.commit !== "string" || !COMMIT.test(put.commit) ||
      put.path !== `${put.thread}/${preview ? "preview" : "verify"}-${id}.png`) return false;
  const start = index.get(id);
  const end = index.get(put.seq + 1);
  if (start?.origin !== "hub" || start.commit !== put.commit || end?.origin !== "hub" ||
      end.ok !== true) return false;
  return preview
    ? put.started === undefined && start.kind === "preview.started" && start.thread === put.thread &&
      end.kind === "preview.finished" && end.thread === put.thread && end.request === start.request &&
      end.commit === put.commit && end.reason === put.path
    : start.kind === "verify.started" && start.about === put.thread &&
      end.kind === "verify.finished" && end.about === put.thread && end.started === id &&
      end.screenshot === put.path;
}

// Read session records without refreshRecord: even the estimate must be read-only.
export function capturePlan(dir: string, project: string, events: Event[], now = Date.now()) {
  const index = new Map(events.map((e) => [e.seq, e]));
  if (index.size !== events.length || events.some((e) => e.v !== 1)) return [];
  const views = deriveAll(events, (id) => {
    try {
      return readRecord(dir, id);
    } catch (error) {
      if (isMissing(error as NodeJS.ErrnoException)) return null;
      throw error;
    }
  });
  const policy = policyOf(readConfig(dir, project));
  const pending = new Set(decisionsOf(events, views, policy).items
    .filter((item) => item.kind === "delivery").map((item) => item.thread));
  // While resolving a post-approval conflict, the decision can disappear from the queue.
  // Keep its evidence through re-review, until the next approval or closure.
  const approvals = new Map<string, number>();
  const resolving = new Set<string>();
  for (const event of events) {
    if (!event.thread) continue;
    if (event.kind === "delivery.approved") {
      approvals.set(event.thread, event.seq);
      resolving.delete(event.thread);
    } else if (
      event.kind === "delivery.progress" && event.origin === "hub" &&
      event.stage === "conflict" && typeof event.approval === "number" &&
      event.approval === approvals.get(event.thread)
    ) resolving.add(event.thread);
  }
  const cards = cardsOf(events);
  const questions = [...cards.values()].filter(isOpen);
  const references = questions.map((card) => JSON.stringify(index.get(card.seq)));
  const byThread = new Map(views.map((view) => [view.thread, view]));
  // A worker's pending notices are kept separate from messages that wake it.
  for (const view of views) {
    for (const event of [...view.undelivered, ...(view.notices ?? [])]) {
      if (event.kind === "message" && typeof event.text === "string") references.push(event.text);
      // Reports quote posts at delivery time. The automatic shelf listing isn't a reference.
      if (event.kind === "report") {
        const report = eventBody(event, cards, byThread, events, null, { includeReportShelf: false });
        references.push(report.text);
      }
    }
  }
  const retired = retiredShots(events);
  const puts = events.filter((e) => e.kind === "file.put");
  const captures = Map.groupBy(puts.toReversed(), (e) => e.thread);
  const closures = Map.groupBy(events.filter((e) => e.kind === "thread.closed"), (e) => e.thread);
  const byPath = Map.groupBy(puts, (e) => shelfPathOf(e).toLowerCase());
  const result: Event[] = [];
  for (const { thread } of views) {
    const closes = closures.get(thread) ?? [];
    const closed = closes[0];
    if (closes.length > 1) continue;
    const age = closed ? now - Date.parse(closed.at) : 0;
    if (closed && !(age >= 3 * DAY)) continue;
    const merged = closed?.merged as { commit?: string; into?: string } | undefined;
    const branch = events.findLast((e) => e.thread === thread &&
      (e.kind === "thread.created" || e.kind === "thread.base"))?.defaultBranch;
    const adopted = closed?.verdict === "adopted" && closed.origin === "hub" &&
      COMMIT.test(merged?.commit ?? "") &&
      (typeof branch !== "string" || merged?.into === "refs/heads/" + branch);
    if (closed && !adopted && (merged || (closed.verdict !== undefined &&
        closed.verdict !== "discarded"))) continue;
    if (!closed && questions.some((q) => q.thread === thread)) continue;
    const protectChecks = !closed && (pending.has(thread) || resolving.has(thread));
    const kept = new Set<string>();
    for (const put of captures.get(thread) ?? []) {
      if (!capture(put, index)) continue;
      const path = String(put.path);
      if (retired.has(path) || byPath.get(path)?.length !== 1 || (closed && put.seq >= closed.seq))
        continue;
      const kind = put.preview === undefined ? "verify" : "preview";
      if (protectChecks && kind === "verify") continue;
      try {
        checkedCapture(dir, project, put);
      } catch {
        continue; // Missing, replaced or unsafe. It cannot stand in for the newest picture.
      }
      // A discarded branch gets a single grace copy across both kinds.
      const slot = !closed ? kind : !adopted && age < 30 * DAY ? "last" : null;
      if (slot && !kept.has(slot)) {
        kept.add(slot);
        continue;
      }
      const name = path.split("/")[1]!;
      if (!references.some((text) => text.includes(name))) result.push(put);
    }
  }
  return result;
}

// Each unlink is the commit callback of its own fsynced receipt. A failed unlink rolls back
// just that receipt. Stop on concurrent ledger changes (including a new card or opting out).
export function cleanCaptures(dir: string, project: string, now = Date.now()) {
  const events = readEvents(dir, project);
  if (!retentionEnabled(events)) return;
  let cursor = events.at(-1)!.seq;
  for (const put of capturePlan(dir, project, events, now)) {
    const written = appendEvents(dir, project, (latest) => {
      if (latest.at(-1)?.seq !== cursor) return [];
      const data = checkedCapture(dir, project, put);
      // Preserve the exact blob proof used by contentMerged, including SHA-256 repositories.
      const blob = (algorithm: string) => createHash(algorithm)
        .update("blob " + data.length + "\0").update(data).digest("hex");
      return [{
        kind: "capture.retired", origin: "hub", thread: put.thread!, path: put.path,
        put: put.seq, commit: put.commit, bytes: put.bytes, sha256: put.sha256,
        blob: blob("sha1"), blob256: blob("sha256"),
      }];
    }, () => { checkedCapture(dir, project, put, true); });
    if (!written.length) break;
    cursor = written[0]!.seq;
  }
}
