// Signs that work is stuck, computed from the ledger on each Hub sweep and handed to the
// coordinator. Each sign is keyed by what it is about; the hub writes one "start" when the sign
// appears and one "end" when it clears, never a repeat. A start wakes the coordinator without
// counting toward its autonomy limit; an end only rides along with its next wake (derive.ts).
// Nothing here notifies the person.
import { COORD } from "./store.ts";
import type { NewEvent } from "./store.ts";
import { breaksSync } from "./delivery-state.ts";
import { automaticBlock, deliveryGate, isBlocking, isStallSignal, STALL_KIND, visible } from "./derive.ts";
import { unhandledRequests, wakeHistory } from "./diagnostics.ts";
import type { Event, ThreadView } from "./types.ts";

export const GATE_MS = 10 * 60_000;
export const ANSWER_MS = 5 * 60_000;
export const LAUNCH_MS = 10 * 60_000;
export const TIMEOUT_WINDOW_MS = 60 * 60_000;
export const WITHDRAWALS = 2;
// Only recent pull-backs count, so the sign clears within this span once the cause is fixed.
// Two within three hours is far more often than a waiting version should meet a moving base.
export const WITHDRAWAL_WINDOW_MS = 3 * 60 * 60_000;
const NAMES = 5;

export type StallSign = "gate" | "withdrawn" | "timeouts" | "same_failure" | "answer" | "launch";
type Detected = { sign: StallSign; key: string; targets: string[]; reason: string };

const TIMEOUT =
  /timed out after|testTimeoutFailure|ETIMEDOUT|Timeout of \d+ ?ms exceeded|cancelledByParent/i;

// Names of failing tests in a node:test output tail (spec or TAP reporter).
export function failingTests(tail: string): string[] {
  const names = new Set<string>();
  for (const line of tail.split("\n")) {
    const tap = /^\s*not ok \d+ - (.+?)(?:\s+#.*)?$/.exec(line);
    const spec = /^\s*✖ (.+?)(?: \([\d.]+m?s\))?$/.exec(line);
    const name = (tap?.[1] ?? spec?.[1])?.trim();
    if (name && !/^failing tests:?$/.test(name)) names.add(name);
  }
  return [...names];
}

function latestChecks(events: Event[], open: Set<string>) {
  const latest = new Map<string, Event>();
  for (const e of events)
    if (e.kind === "verify.finished" && typeof e.about === "string" && open.has(e.about))
      latest.set(e.about, e);
  return latest;
}

// Threads whose check waits for the host-wide check slot: their latest wait has no start or skip
// after it (verify.ts verifyWaitOf). Read from the raw ledger so the count works whether or not
// this build lists the kind as known.
export function checkWaits(events: Event[]): string[] {
  const waiting = new Map<string, number>();
  for (const e of events) {
    if (typeof e.about !== "string") continue;
    if (e.kind === "verify.waiting") waiting.set(e.about, e.seq);
    else if (e.kind === "verify.started" || e.kind === "verify.skipped") waiting.delete(e.about);
  }
  return [...waiting.keys()];
}

// Syncs that pulled back the version the coordinator had handed to the person: a non-mechanical
// sync whose starting head is the reviewed one. Like deliveryState, the reviewed head itself
// holds until the next review (a reply turn leaves it as is, and a worker change moves the head
// so the next sync starts elsewhere); a head carried forward by mechanical syncs holds only until
// something breaks the chain, as in reviewChains. Pull-backs without a sync (a hold, pending
// input, a failed check after approval) carry no syncedHead and are not counted.
export function syncWithdrawals(mine: Event[]): Event[] {
  let reviewed: string | null = null;
  let carried: string | null = null;
  const out: Event[] = [];
  for (const e of mine) {
    if (
      e.kind === "thread.reviewed" &&
      e.from === "coord" &&
      typeof e.head === "string" &&
      typeof e.checks === "string"
    ) {
      reviewed = carried = e.head;
      continue;
    }
    if (reviewed === null) continue;
    if (e.kind === "delivery.progress" && e.origin === "hub" && typeof e.syncedHead === "string") {
      if (e.mechanicalSync === true)
        carried = carried !== null && e.syncedFrom === carried ? e.syncedHead : null;
      else {
        if (e.syncedFrom === reviewed || e.syncedFrom === carried) out.push(e);
        carried = null;
      }
    } else if (breaksSync(e)) carried = null;
  }
  return out;
}

function elapsed(now: number, at: unknown, ms: number) {
  return typeof at === "string" && now - Date.parse(at) >= ms;
}

export function detectStalls(history: Event[], views: ThreadView[], now = Date.now()): Detected[] {
  const events = visible(history);
  const found: Detected[] = [];
  const threads = views.filter((v) => v.role === "thread" && v.thread !== COORD);
  const open = threads.filter((v) => v.state !== "done");
  const openIds = new Set(open.map((v) => v.thread));

  for (const v of open) {
    const mine = events.filter((e) => e.thread === v.thread);
    // (a) The automatic delivery has stopped for the same reason for a while.
    // A stop that only the person can clear (a hold, a rejected line, a direct external read) is
    // not stuck once the coordinator has reviewed the current head: it sits in the approval list.
    // Without that review the coordinator may have missed it, so it is still a sign.
    const gate = deliveryGate(events, v.thread, v.undelivered.length > 0);
    const personal =
      typeof gate?.reason === "string" &&
      gate.reason === automaticBlock({ ...v, cards: [], undelivered: [] }) &&
      v.delivery?.review !== undefined;
    if (gate && !personal && elapsed(now, gate.at, GATE_MS))
      found.push({
        sign: "gate",
        key: "gate:" + v.thread,
        targets: [v.thread],
        reason: `納品が同じ理由で ${Math.floor((now - Date.parse(gate.at)) / 60_000)} 分止まっています: ${String(gate.reason)}`,
      });
    // (b) A version waiting for approval was pulled back by syncs again and again, lately.
    const withdrawals = syncWithdrawals(mine).filter(
      (e) => !elapsed(now, e.at, WITHDRAWAL_WINDOW_MS),
    );
    if (withdrawals.length >= WITHDRAWALS && v.delivery?.stage === "review")
      found.push({
        sign: "withdrawn",
        key: "withdrawn:" + v.thread,
        targets: [v.thread],
        reason: `承認待ちの版が取り込みで ${withdrawals.length} 回引っ込みました。最後の理由: ${String(withdrawals.at(-1)!.reason ?? "統合結果が確認した変更と異なります")}`,
      });
    // (e) The thread waits on a card that already has an answer.
    if (v.state === "blocked" && !v.cards.some(isBlocking)) {
      const declared = mine.findLast((e) => e.kind === "state" && e.casmId === v.casmId);
      const answered = v.cards
        .filter((c) => c.answered !== null)
        .toSorted((a, b) => a.answered!.seq - b.answered!.seq)
        .at(-1);
      if (answered && declared) {
        const after = answered.answered!.seq > declared.seq;
        const says = /カード|回答|答え/.test(String(declared.reason ?? ""));
        if (
          (after && elapsed(now, answered.answered!.at, ANSWER_MS)) ||
          (!after && says && v.waitFor === "human" && elapsed(now, declared.at, ANSWER_MS))
        )
          found.push({
            sign: "answer",
            key: `answer:${v.thread}:${answered.card}`,
            targets: [v.thread],
            reason: after
              ? `カード ${answered.card} に回答がありますが、担当は回答の後も止まったままです`
              : `担当はカードの回答を待つと報告していますが、カード ${answered.card} には回答が記録されています`,
          });
      }
    }
    // (f) A thread that never started, or whose start failed.
    if (v.casmId === null && v.state === "idle" && elapsed(now, v.createdAt, LAUNCH_MS))
      found.push({
        sign: "launch",
        key: "launch:thread:" + v.thread,
        targets: [v.thread],
        reason: `スレッドを作ってから ${Math.floor((now - Date.parse(v.createdAt!)) / 60_000)} 分たっても起動していません`,
      });
    const { wakeFailures, lastWakeError } = wakeHistory(mine, v.thread);
    if (wakeFailures > 0 && v.state !== "failed")
      found.push({
        sign: "launch",
        key: "launch:wake:" + v.thread,
        targets: [v.thread],
        reason: `担当の起動に ${wakeFailures} 回失敗しています: ${lastWakeError ?? "理由不明"}`,
      });
  }
  for (const { request, cardId } of unhandledRequests(events))
    if (cardId === null && elapsed(now, request.at, LAUNCH_MS))
      found.push({
        sign: "launch",
        key: "launch:request:" + request.seq,
        targets: [],
        reason: `起票の依頼「${String(request.title)}」が ${Math.floor((now - Date.parse(request.at)) / 60_000)} 分たっても処理されていません（同時実行の枠待ちのこともあります）`,
      });

  // (c)(d) The latest check of each open thread, read from its output tail. An estimate only:
  // the tail keeps the last few thousand characters.
  const failed = [...latestChecks(events, openIds).values()].filter(
    (e) => e.ok !== true && e.movedTo === undefined,
  );
  const timedOut = failed.filter(
    (e) =>
      !elapsed(now, e.at, TIMEOUT_WINDOW_MS) &&
      (TIMEOUT.test(String(e.tail ?? "")) || /timed out/.test(String(e.reason ?? ""))),
  );
  if (timedOut.length >= 2) {
    const running = events.filter(
      (s) =>
        s.kind === "verify.started" &&
        !events.some((f) => f.kind === "verify.finished" && f.started === s.seq),
    ).length;
    const ids = timedOut.map((e) => String(e.about)).toSorted();
    found.push({
      sign: "timeouts",
      key: "timeouts",
      targets: ids,
      reason: `${ids.length} つの枝の最新の検査が時間切れで落ちています（このプロジェクトで実行中の検査 ${running} 件、順番待ち ${checkWaits(history).length} 件）。検査はホスト全体で同時に1件なので、検査どうし以外の負荷による時間切れを疑います`,
    });
  }
  const byName = new Map<string, Set<string>>();
  for (const e of failed)
    for (const name of failingTests(String(e.tail ?? "")))
      byName.set(name, (byName.get(name) ?? new Set()).add(String(e.about)));
  const groups = new Map<string, { targets: string[]; names: string[] }>();
  for (const [name, set] of byName) {
    if (set.size < 2) continue;
    const targets = [...set].toSorted();
    const key = "same_failure:" + targets.join(",");
    const group = groups.get(key) ?? { targets, names: [] };
    group.names.push(name);
    groups.set(key, group);
  }
  for (const [key, { targets, names }] of groups)
    found.push({
      sign: "same_failure",
      key,
      targets,
      reason:
        "別々の枝の最新の検査で、同じテストが落ちています。既定の枝の側の原因を疑います: " +
        names.slice(0, NAMES).join(" / ") +
        (names.length > NAMES ? ` ほか ${names.length - NAMES} 件` : ""),
    });
  return found;
}

// Keys whose last signal was a start.
export function activeStalls(events: Event[]): Map<string, Event> {
  const active = new Map<string, Event>();
  for (const e of events) {
    if (!isStallSignal(e) || typeof e.key !== "string") continue;
    if (e.phase === "start") active.set(e.key, e);
    else active.delete(e.key);
  }
  return active;
}

export function stallSignals(history: Event[], views: ThreadView[], now = Date.now()): NewEvent[] {
  const coord = views.find((v) => v.thread === COORD);
  // An unstarted coordinator would only pile these up; its first input comes from the person.
  if (!coord?.casmId) return [];
  const active = activeStalls(visible(history));
  const detected = detectStalls(history, views, now);
  const keys = new Set(detected.map((d) => d.key));
  const out: NewEvent[] = [];
  for (const d of detected)
    if (!active.has(d.key))
      out.push({ kind: STALL_KIND, origin: "hub", thread: COORD, phase: "start", ...d });
  for (const [key, start] of active)
    if (!keys.has(key))
      out.push({
        kind: STALL_KIND,
        origin: "hub",
        thread: COORD,
        phase: "end",
        sign: start.sign,
        key,
        targets: start.targets,
        started: start.seq,
        reason: "解消しました",
      });
  return out;
}
