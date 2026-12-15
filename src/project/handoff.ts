import { acquireLock, keyedLockHeld, type SessionRecord } from "../state.ts";
import {
  currentSession,
  deriveThread,
  isOpen,
  isThreadRequest,
  relaysOf,
  visible,
  type RecordLookup,
} from "./derive.ts";
import { approvedDelivery } from "./delivery-state.ts";
import { repoGit, resumeLocationProblem } from "./git.ts";
import { handoffs } from "./handoff-links.ts";
import { queueIndex } from "./queue-state.ts";
import { COORD, type Event } from "./store.ts";
import { recordLookup } from "./thread.ts";
import { verifyOf } from "./verify.ts";

export { handoffs };

export function linkProblem(
  events: Event[],
  thread: string,
  to?: string,
  links = handoffs(events),
) {
  const source = currentSession(events, thread);
  if (
    source?.role !== "thread" ||
    events.some((e) => e.thread === thread && e.kind === "thread.closed")
  )
    return "引き継ぎ元が存在しないか終了しています";
  if (to && (to === thread || currentSession(events, to)?.role !== "thread"))
    return "同じプロジェクトの別の担当を指定してください";
  if (
    to &&
    events.some((e) => e.thread === to && e.kind === "thread.closed" && e.seq <= source.seq)
  )
    return "引き継ぎ先は元の起票より前に終了しています";
  if (links.get(thread)?.to === null) return "引き継ぎ先を起票中です";
  const seen = new Set([thread]);
  for (let id = to; id; id = links.get(id)?.to ?? undefined) {
    if (seen.has(id)) return "引き継ぎが循環します";
    seen.add(id);
  }
}

// All handoff checks in one append share a budget below the project lock retry window.
export function handoffDeadline() {
  return performance.now() + 1500;
}

function cleanSource(record: SessionRecord, deadline: number) {
  if (record.cloud !== null) return "クラウドの変更を確認できません";
  if (record.mode === "read-only" && record.worktree === null && record.write === false) return;
  const tree = record.worktree;
  if (
    record.mode !== "worktree" ||
    !tree ||
    tree.removed !== false ||
    tree.error !== null ||
    tree.cloudConflict
  )
    return "作業ツリーを確認できません";
  const timeout = "作業枝の確認が時間切れになりました";
  if (performance.now() >= deadline) return timeout;
  const reason = checkWorktree(record, tree, deadline);
  return performance.now() >= deadline ? timeout : reason;
}

// A worktree thread whose branch, index and files are all still at the base it started from.
export function unchangedWorktree(record: SessionRecord, deadline = handoffDeadline()): boolean {
  return record.mode === "worktree" && cleanSource(record, deadline) === undefined;
}

function checkWorktree(
  record: SessionRecord,
  tree: NonNullable<SessionRecord["worktree"]>,
  deadline: number,
) {
  const run = (repo: string, args: string[]) =>
    repoGit(repo, args, process.env, Math.max(1, Math.ceil(deadline - performance.now())));
  if (resumeLocationProblem(record, run)) return "作業枝と作業場所の対応を確認できません";
  if (!tree.base || tree.head !== tree.base || tree.commits !== 0)
    return "作業枝に変更が残っています";
  const status = run(tree.path, [
    "--no-optional-locks",
    "status",
    "--porcelain=v2",
    "--branch",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ]);
  if (
    status.status !== 0 ||
    status.stderr ||
    !tree.branch ||
    !status.stdout.startsWith("# branch.oid " + tree.base + "\n# branch.head " + tree.branch + "\n")
  )
    return "作業枝と起点の一致を確認できません";
  if (status.stdout.split("\n").some((line) => line && !line.startsWith("# ")))
    return "作業ツリーに変更が残っています";
  const branch = run(tree.repo, ["rev-parse", "--verify", "refs/heads/" + tree.branch]);
  if (
    branch.status !== 0 ||
    branch.stdout.trim() !== tree.base ||
    run(tree.path, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]).status !== 1
  )
    return "作業枝の状態を確認できません";
}

function completedResult(record: SessionRecord, closed: Event) {
  if (record.mode === "read-only")
    return record.write === false && record.worktree === null && record.cloud === null;
  const merged = closed.merged as { branch?: unknown; commit?: unknown } | undefined;
  const branch = record.worktree?.branch ?? record.cloud?.branch;
  return (
    (record.mode === "worktree" || record.mode === "cloud") &&
    !!branch &&
    !record.worktree?.error &&
    closed.verdict === "adopted" &&
    merged?.branch === branch &&
    typeof merged.commit === "string" &&
    !!merged.commit
  );
}

export function waitingAfter(events: Event[], thread: string) {
  return events.some(
    (e) =>
      Array.isArray(e.after) &&
      e.after.includes(thread) &&
      (e.kind === "thread.created"
        ? !events.some((r) => r.thread === e.thread && r.kind === "thread.closed")
        : isThreadRequest(e) &&
          !events.some(
            (r) =>
              (r.kind === "thread.created" && r.requestSeq === e.seq) ||
              (r.kind === "thread.refused" && r.about === e.seq),
          )),
  );
}

// Used for the advisory summary and repeated under the project and both session locks.
export function handoffProblem(
  events: Event[],
  project: string,
  thread: string,
  to: string,
  lookup: RecordLookup,
  deadline = handoffDeadline(),
) {
  const links = handoffs(events);
  const link = links.get(thread);
  if (link?.to !== to || thread === to) return "引き継ぎ元と先の対応が記録されていません";
  const problem = linkProblem(events, thread, to, links);
  if (problem) return problem;
  const pair = events.filter((e) => e.thread === thread || e.thread === to);
  if (visible(pair).length !== pair.length) return "未対応の帳簿記録があります";
  if (waitingAfter(events, thread)) return "元を after で待つ依頼があります";
  const queue = queueIndex(events);
  const relays = relaysOf(events);
  for (const id of [to, thread]) {
    const session = currentSession(events, id);
    const record = typeof session?.casmId === "string" ? lookup(session.casmId) : null;
    if (
      !record ||
      session?.role !== "thread" ||
      record.project?.name !== project ||
      record.project.thread !== id ||
      record.project.role !== "thread" ||
      record.casmId !== session.casmId ||
      record.mode !== session.mode ||
      !session.handle ||
      record.aliases[0] !== session.handle
    )
      return id + " のセッションを確認できません";
    if (verifyOf(events, id)?.state === "running") return id + " は検査中です";
    const mine = events.filter((e) => e.thread === id);
    if (
      mine.filter((e) => e.kind === "thread.created").length !== 1 ||
      mine.filter((e) => e.kind === "thread.closed").length > 1
    )
      return id + " の起票・終了記録が重複しています";
    const closed = mine.find((e) => e.kind === "thread.closed");
    if (id === thread && closed) return "既に閉じています";
    if (id === to && !closed) return "引き継ぎ先が未完了です";
    if (closed?.verdict === "discarded") return "引き継ぎ先は破棄されました";
    if (closed?.from === COORD) return "調整役による終了は引き継ぎ先の成功に数えません";
    if (
      id === to &&
      closed &&
      (!["human", "hub"].includes(closed.origin) ||
        (closed.verdict !== undefined && closed.verdict !== "adopted") ||
        (closed.origin === "hub" && closed.auto !== true && closed.verdict !== "adopted"))
    )
      return "引き継ぎ先の完了を確認できません";

    // A closed view masks pending messages, failures and the last worker declaration.
    const view = deriveThread(closed ? events.filter((e) => e !== closed) : events, id, lookup);
    if (view.cards.some(isOpen)) return id + " に未回答のカードがあります";
    // A closed successor never takes an answer: it goes to the coordinator instead (missingRelays),
    // and once that notice is delivered nothing is left for the successor.
    const relayed = (e: Event) =>
      closed !== undefined &&
      e.kind === "card.answered" &&
      e.relay !== undefined &&
      queue.delivered.has(relays.get(e.card)?.seq ?? -1);
    if (
      view.undelivered.some((e) => !relayed(e)) ||
      mine.some(
        (e) => e.kind === "message" && !queue.delivered.has(e.seq) && !queue.withdrawn.has(e.seq),
      )
    )
      return id + " に未配達の入力があります";
    if ([...queue.claims.values()].some((e) => e.thread === id)) return id + " は配達中です";
    const last = mine.findLast((e) => e.kind === "turn.finished");
    if (
      record.status !== "done" ||
      record.reason === "interrupted" ||
      record.turns.at(-1)?.status !== "done" ||
      last?.status !== "done" ||
      last.casmId !== record.casmId ||
      last.turn !== record.turns.length ||
      view.turns !== record.turns.length
    )
      return id + " の実行終了を確認できません";
    if (closed) {
      if (
        last.seq >= closed.seq ||
        !completedResult(record, closed) ||
        !["review_ready", "idle"].includes(view.state) ||
        deriveThread(events, id, lookup).delivery
      )
        return "引き継ぎ先の成果の完了を確認できません";
    } else {
      if (view.state !== "blocked" || view.waitFor !== "coordinator" || view.readNotice)
        return "元は調整役待ちではありません";
      if (last.seq > link.seq) return "元が再開されました。対応を再確認してください";
      if (
        view.deliveryHold ||
        approvedDelivery(events, id) ||
        (view.delivery && view.delivery.stage !== "work")
      )
        return "元は納品前確認または納品処理中です";
      return cleanSource(record, deadline);
    }
  }
  return "引き継ぎ元を確認できません";
}

// What the coordinator does next for each reason a handoff close cannot happen yet.
const HANDOFF_NEXT: [RegExp, string][] = [
  [
    /引き継ぎ元と先の対応が記録されていません$/,
    '先に {"kind":"thread.handoff","thread":"元","to":"先"} で組を記録する（新しく立てるなら thread.new に handoffFrom を付ける）',
  ],
  [/引き継ぎ先を起票中です$/, "引き継ぎ先の起票が終わるのを待つ"],
  [
    /元は調整役待ちではありません$/,
    'thread.send で元に、作業枝を変更なしのまま {"kind":"state","state":"blocked","waitFor":"coordinator","reason":"引き継ぎ先に任せた"} で止まるよう頼み、停止の報告を待つ',
  ],
  [
    /元が再開されました。対応を再確認してください$/,
    "元の最新の報告を確かめ、引き継ぐなら thread.handoff で組を記録し直す",
  ],
  [/引き継ぎ先が未完了です$/, "引き継ぎ先が人の承認で完了（done）になるのを待つ"],
  [
    /引き継ぎ先の(完了|成果の完了)を確認できません$/,
    "引き継ぎ先が人の承認で採用されて既定の枝に取り込まれた後でなければ閉じられない。破棄された・調整役が閉じた先なら、別の引き継ぎ先を立てる",
  ],
  [
    /(作業枝|作業ツリー)に変更が残っています$/,
    "変更が残る元は引き継ぎ済みでは閉じられない。元に review_ready で納品させるか、変更の扱いを人に判断してもらう",
  ],
  [/元を after で待つ依頼があります$/, "after で元を待つ依頼の扱いが決まるまで閉じない"],
  [/に未回答のカードがあります$/, "人の回答を待つ"],
  [
    /に未配達の入力があります$/,
    "配達を待つか、自分が送った発言なら message.withdraw か message.reroute で片付ける",
  ],
  [/(は配達中です|は起動中です|は検査中です)$/, "終わるのを待ってから出し直す"],
  [/元は納品前確認または納品処理中です$/, "納品の扱いが決まるまで閉じない"],
];

export function handoffNext(problem: string) {
  const next = HANDOFF_NEXT.find(([pattern]) => pattern.test(problem))?.[1];
  return next ? problem + "。次の一手: " + next + "。" : problem;
}

export function checkHandoff(
  dir: string,
  project: string,
  events: Event[],
  thread: string,
  to: string,
  releases?: Map<string, () => void>,
  deadline = handoffDeadline(),
) {
  try {
    for (const id of [thread, to]) {
      const session = currentSession(events, id);
      if (
        typeof session?.handle !== "string" ||
        !session.handle ||
        typeof session.casmId !== "string"
      )
        return id + " のセッションが不明です";
      if (keyedLockHeld(dir, "launch:" + session.casmId)) return id + " は起動中です";
      if (releases && !releases.has(session.handle))
        releases.set(session.handle, acquireLock(dir, session.handle, true));
    }
    return handoffProblem(events, project, thread, to, recordLookup(dir), deadline);
  } catch {
    return "実行中またはセッション・作業枝を確認できません";
  }
}

export function handoffSummary(dir: string, project: string, events: Event[]) {
  const lines: string[] = [];
  for (const [thread, { to }] of handoffs(events)) {
    if (events.some((e) => e.thread === thread && e.kind === "thread.closed")) continue;
    const reason = to ? checkHandoff(dir, project, events, thread, to) : "起票待ち";
    lines.push(
      "引き継ぎ " +
        thread +
        " → " +
        (to ?? "未定") +
        "　" +
        (reason
          ? handoffNext(reason)
          : '元を引き継ぎ済みとして終了できます。{"kind":"thread.close","thread":"' +
            thread +
            '","handedTo":"' +
            to +
            '","reason":"受け取った成果"} を出す'),
    );
  }
  return lines;
}
