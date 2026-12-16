// Signs that work is stuck, computed from the ledger on each Hub sweep and handed to the
// coordinator. Each sign is keyed by what it is about; the hub writes one "start" when the sign
// appears and one "end" when it clears, never a repeat. A start wakes the coordinator without
// counting toward its autonomy limit; an end only rides along with its next wake (derive.ts).
// Nothing here notifies the person.
import { COORD } from "./store.ts";
import type { NewEvent } from "./store.ts";
import { breaksSync } from "./delivery-state.ts";
import {
  automaticBlock,
  deliveryGate,
  isBlocking,
  isOpen,
  isStallSignal,
  KNOWN,
  STALL_KIND,
  standsReady,
  visible,
} from "./derive.ts";
import { unhandledRequests, wakeHistory } from "./diagnostics.ts";
import { isNotice } from "./message-source.ts";
import type { Event, ThreadView } from "./types.ts";
import { verifyOf, verifyWaitOf } from "./verify.ts";

export const GATE_MS = 10 * 60_000;
export const ANSWER_MS = 5 * 60_000;
export const LAUNCH_MS = 10 * 60_000;
// A stop that nobody will move is a sign once the hub's next sweeps and the coordinator's reply to
// the report have had time to act on it.
export const SETTLE_MS = 2 * 60_000;
export const WAIT_MS = 5 * 60_000;
const QUOTE = 300;
export const TIMEOUT_WINDOW_MS = 60 * 60_000;
export const WITHDRAWALS = 2;
// Only recent pull-backs count, so the sign clears within this span once the cause is fixed.
// Two within three hours is far more often than a waiting version should meet a moving base.
export const WITHDRAWAL_WINDOW_MS = 3 * 60 * 60_000;
const NAMES = 5;

export type StallSign =
  | "gate"
  | "withdrawn"
  | "timeouts"
  | "same_failure"
  | "answer"
  | "launch"
  | "hub_wait"
  | "reply"
  | "after"
  | "sync";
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

function clipped(text: unknown) {
  const line = String(text ?? "").replace(/\s+/g, " ").trim();
  return line.length > QUOTE ? line.slice(0, QUOTE) + "…" : line;
}

// The host check of this thread is queued or running: its delivery waits in line, not stuck.
function checking(events: Event[], thread: string) {
  return verifyWaitOf(events, thread) !== null || verifyOf(events, thread)?.state === "running";
}

// The later of the gate and the thread's last finished check: a gate that outlived its queue
// counts from when the check ended.
function gateSince(events: Event[], thread: string, at: string) {
  const finished = events.findLast(
    (e) => (e.kind === "verify.finished" || e.kind === "verify.skipped") && e.about === thread,
  );
  return finished && Date.parse(finished.at) > Date.parse(at) ? finished.at : at;
}

// Nothing but the thread's own next turn or the coordinator moves a thread with input queued,
// an open card or a conflict the hub is expanding, so those are not stuck here.
function quiet(v: ThreadView) {
  return (
    !v.undelivered.length &&
    !v.cards.some(isOpen) &&
    v.delivery?.stage !== "conflict" &&
    v.delivery?.stage !== "updating"
  );
}

const SYNC = /同期|取り込|展開|衝突|merge|マージ/i;
const HUB = /hub|ハブ/i;

// (g) A thread stopped to wait for the hub to do what the hub does only for review_ready
// threads: take in the default branch or expand a conflict. The hub works on a blocked thread
// only for a work-in-progress screenshot it asked for.
function hubWait(events: Event[], v: ThreadView, now: number): Detected | null {
  if (v.state !== "blocked" || !quiet(v)) return null;
  const reason = String(v.reason ?? "");
  const forHub = v.waitFor === "hub";
  if (!forHub && !(v.waitFor === "coordinator" && HUB.test(reason) && SYNC.test(reason)))
    return null;
  const preview = events.some(
    (e) =>
      e.kind === "preview.requested" &&
      e.thread === v.thread &&
      !events.some((f) => f.kind === "preview.finished" && f.request === e.seq),
  );
  if (preview) return null;
  const declared = events.findLast(
    (e) => e.kind === "state" && e.thread === v.thread && e.casmId === v.casmId,
  );
  if (!elapsed(now, declared?.at, WAIT_MS)) return null;
  const sync = SYNC.test(reason);
  const whom = forHub ? "hub" : "調整役（hub の処理）";
  // Builds that know thread.sync let the coordinator ask the hub for the merge directly.
  const next = KNOWN.has("thread.sync")
    ? `thread.sync で ${v.thread} へのデフォルトブランチの取り込みを hub に一度だけ頼む`
    : "thread.send で、作業ブランチを変えずに state review_ready で報告し直すよう頼む（hub が取り込み、衝突があれば展開して担当に返します）";
  return {
    sign: "hub_wait",
    key: `hub_wait:${v.thread}:${declared!.seq}`,
    targets: [v.thread],
    reason: sync
      ? `${v.thread} は「${clipped(reason)}」と報告して${whom}を待っています。hub が自分からデフォルトブランチを取り込み、衝突を展開するのは review_ready の案件だけで、blocked のままでは動きません。次の操作: ${next}`
      : `${v.thread} は「${clipped(reason)}」と報告して hub を待っています。hub が blocked の案件に行うのは依頼された途中撮影だけで、その依頼もないため動きません。次の操作: 何を待っているかを確かめ、thread.send で再開か報告のし直しを頼む`,
  };
}

// (h) The coordinator asked something and the thread answered with posts only. A turn without a
// state line derives as idle, and the hub reports only states, so the answer never reaches the
// coordinator. A notice (thread.send with notice) needs no answer.
function silentReply(events: Event[], v: ThreadView, now: number): Detected | null {
  if (v.state !== "idle" || v.casmId === null || v.turns === 0 || !quiet(v)) return null;
  const mine = events.filter((e) => e.thread === v.thread && e.casmId === v.casmId);
  const finished = mine.findLast((e) => e.kind === "turn.finished" && e.turn === v.turns);
  if (finished?.status !== "done" || !elapsed(now, finished.at, SETTLE_MS)) return null;
  if (mine.some((e) => e.kind === "state" && e.turn === v.turns)) return null;
  const asked = mine
    .filter((e) => e.kind === "delivered" && e.turn === v.turns)
    .flatMap((e) => (Array.isArray(e.seqs) ? (e.seqs as number[]) : []))
    .map((seq) => events.find((e) => e.seq === seq))
    .find((e) => e?.kind === "message" && e.from === "coord" && !isNotice(e));
  if (!asked) return null;
  const post = mine.findLast((e) => e.kind === "post" && e.turn === v.turns);
  return {
    sign: "reply",
    key: `reply:${v.thread}:${v.casmId}:${v.turns}`,
    targets: [v.thread],
    reason:
      (post
        ? `${v.thread} は調整役の依頼に post だけで答え、状態を付けずにターンを終えました。状態のないターンは報告として届きません。最後の post: 「${clipped(post.text)}」`
        : `${v.thread} は調整役の依頼を受けたターンを、post も状態も付けずに終えました。`) +
      "次の操作: 答えを確かめて続きを決める。続きが要るなら thread.send で頼み、終わりに state を付けるよう添える",
  };
}

// (i) A thread waits through after on one that went idle without a state and does not stand on
// an earlier review_ready (derive.ts standsReady), so nobody will move it. A failed one fails the
// waiter, a paused one is the person's choice, and a blocked one is its own sign or a proper wait.
function stuckAfter(events: Event[], v: ThreadView, byId: Map<string, ThreadView>, now: number) {
  if (v.state !== "waiting") return [];
  const found: Detected[] = [];
  for (const id of v.after) {
    const dep = byId.get(id);
    if (!dep || !quiet(dep)) continue;
    if (dep.state !== "idle" || dep.turns === 0 || standsReady(events, dep)) continue;
    const last = events.findLast((e) => e.thread === dep.thread && e.kind === "turn.finished");
    if (!elapsed(now, last?.at, SETTLE_MS)) continue;
    found.push({
      sign: "after",
      key: `after:${v.thread}:${dep.thread}`,
      targets: [v.thread, dep.thread],
      reason: `${v.thread} は ${dep.thread} が ${v.waitDelivery ? "完了する" : "review_ready か完了になる"}のを待って始まりません。${dep.thread} は状態を付けずにターンを終えて idle に戻りました。このままでは誰も動かしません。次の操作: ${dep.thread} に thread.send で、作業が終わっていれば state review_ready で報告し直すよう頼む`,
    });
  }
  return found;
}

// (j) A merge the coordinator asked for with thread.sync that the hub dropped. The hub takes it
// only while the worker still waits in the same session and turn with nothing queued, and leaves
// a receipt (syncRequest) when it does; once that breaks, it skips the request without a word.
// Read from the raw ledger, like checkWaits, so the sign works on builds that know the kind.
function droppedSyncs(history: Event[], byId: Map<string, ThreadView>, now: number) {
  const handled = new Set(history.map((e) => e.syncRequest).filter((n) => typeof n === "number"));
  const latest = new Map<string, Event>();
  for (const e of history)
    if (e.kind === "thread.sync" && e.from === COORD && typeof e.thread === "string")
      latest.set(e.thread, e);
  const found: Detected[] = [];
  for (const [thread, request] of latest) {
    const v = byId.get(thread);
    // A thread that reported review_ready takes the merge the ordinary way.
    if (!v || handled.has(request.seq) || v.state === "done" || v.state === "review_ready")
      continue;
    const progressed = history.some(
      (e) => e.thread === thread && e.kind === "delivery.progress" && e.seq > request.seq,
    );
    const why =
      v.casmId !== request.worker
        ? "担当のセッションが替わりました"
        : v.turns !== request.workerTurn
          ? "担当のターンが進みました"
          : v.undelivered.length
            ? "担当に未配達の発言があります"
            : v.cards.some(isOpen)
              ? "担当に未回答のカードがあります"
              : v.state !== "blocked" || (v.waitFor !== "hub" && v.waitFor !== "coordinator")
                ? "担当が hub か調整役を待つ停止ではなくなりました"
                : progressed
                  ? "その後に納品の状況が記録されました"
                  : null;
    if (!elapsed(now, request.at, why ? SETTLE_MS : WAIT_MS)) continue;
    found.push({
      sign: "sync",
      key: `sync:${thread}:${request.seq}`,
      targets: [thread],
      reason: `調整役が頼んだ ${thread} へのデフォルトブランチの取り込み（thread.sync、[seq ${request.seq}]）を、hub は行っていません。${why ?? `${Math.floor((now - Date.parse(request.at)) / 60_000)} 分たっても処理されていません`}。担当には何も届いていません。次の操作: 担当の今の状態を確かめ、まだ取り込みが要るなら、担当が hub か調整役を待って止まっていることを確かめてから thread.sync を出し直す`,
    });
  }
  return found;
}

export function detectStalls(history: Event[], views: ThreadView[], now = Date.now()): Detected[] {
  const events = visible(history);
  const found: Detected[] = [];
  const threads = views.filter((v) => v.role === "thread" && v.thread !== COORD);
  const open = threads.filter((v) => v.state !== "done");
  const openIds = new Set(open.map((v) => v.thread));
  const byId = new Map(threads.map((v) => [v.thread, v]));

  for (const v of open) {
    const mine = events.filter((e) => e.thread === v.thread);
    // (a) The automatic delivery has stopped for the same reason for a while.
    // A stop that only the person can clear (a hold, a rejected line, a direct external read) is
    // not stuck once the coordinator has reviewed the current head: it sits in the approval list.
    // Without that review the coordinator may have missed it, so it is still a sign.
    // A check waiting for the host slot or running is a proper wait: the gate counts from its end.
    const gate = deliveryGate(events, v.thread, v.undelivered.length > 0);
    const personal =
      typeof gate?.reason === "string" &&
      gate.reason === automaticBlock({ ...v, cards: [], undelivered: [] }) &&
      v.delivery?.review !== undefined;
    const since = gate && gateSince(events, v.thread, gate.at);
    if (gate && !personal && !checking(events, v.thread) && elapsed(now, since, GATE_MS))
      found.push({
        sign: "gate",
        key: "gate:" + v.thread,
        targets: [v.thread],
        reason: `納品が同じ理由で ${Math.floor((now - Date.parse(since!)) / 60_000)} 分止まっています: ${String(gate.reason)}`,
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
    for (const d of [hubWait(events, v, now), silentReply(events, v, now)]) if (d) found.push(d);
    found.push(...stuckAfter(events, v, byId, now));
    const { wakeFailures, lastWakeError } = wakeHistory(mine, v.thread);
    if (wakeFailures > 0 && v.state !== "failed")
      found.push({
        sign: "launch",
        key: "launch:wake:" + v.thread,
        targets: [v.thread],
        reason: `担当の起動に ${wakeFailures} 回失敗しています: ${lastWakeError ?? "理由不明"}`,
      });
  }
  found.push(...droppedSyncs(history, byId, now));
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
      reason: `${ids.length} つの作業ブランチの最新の検査が時間切れで落ちています（このプロジェクトで実行中の検査 ${running} 件、順番待ち ${checkWaits(history).length} 件）。検査はホスト全体で同時に1件なので、検査どうし以外の負荷による時間切れを疑います`,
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
        "別々の作業ブランチの最新の検査で、同じテストが落ちています。デフォルトブランチの側の原因を疑います: " +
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
