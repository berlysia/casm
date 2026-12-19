import { proposeDiscard } from "./discard.ts";
import { pendingDiscard } from "./discard-state.ts";
// casm project: the supervisor turns a worker's "@casm" lines into ledger events. Lines are read
// while the turn runs (stage 2) and again from the final result; a line already taken live is
// skipped at the end. The final read happens before the record is saved as finished, so the
// ledger never lags a finished turn even without a hub.
import {
  unchangedWorktree,
  checkHandoff,
  handoffDeadline,
  handoffNext,
  handoffs,
  linkProblem,
} from "./handoff.ts";
import { reviewerFor, suspended } from "./resolution.ts";
import { feedbackReceipt } from "./feedback.ts";
import { LOOKUP_KIND } from "./ledger-lookup.ts";
import { memoryRead } from "./memory-read.ts";
import { pinReadPaths, readOperation } from "./shared-read.ts";
import { queueOperation, queueAction } from "./reroute.ts";
import { approvedDelivery } from "./delivery-state.ts";
import { retryProblem } from "./verify.ts";
import { join } from "node:path";
import { CLAIMED, names, readJson, steerDir, type Inbox } from "./steer-inbox.ts";
import { messageControl } from "./queue-view.ts";
import { queueIndex } from "./queue-state.ts";
import { repoGit } from "./git.ts";
import { acquireLock, errorMessage, keyedLockHeld } from "../state.ts";
import type { SessionRecord } from "../state.ts";
import { failedTurnProblem, recordLookup } from "./thread.ts";
import {
  cardsOf,
  currentSession,
  deriveThread,
  isBlocking,
  isOpen,
  visible,
  waitingForSync,
} from "./derive.ts";
import { putFromBranch, reviewImages, snapshotAttachments } from "./files.ts";
import { MAX_ATTACHMENTS } from "./types.ts";
import { matcher, payloadOf } from "./control.ts";
import { receivedBytes, readLines, splitLines } from "./protocol.ts";
import type { Budget, Proto } from "./protocol.ts";
import { holdEvents, holdReason } from "./hold.ts";
import { requireHoldSupport } from "./runtime.ts";
import { appendEvents, COORD, LEDGER_VERSION, readConfig } from "./store.ts";
import type { Event, NewEvent } from "./store.ts";
import { ledgerBasis, type TaintBasisInput } from "./taint-basis.ts";

export type IngestResult = { result: string | null; note: string | null; ok: boolean };
// Payloads already taken during the turn, with how many times each was seen.
// Valid puts reserve their budget live, even when absent from the final result.
export type LiveLines = Map<string, number> & {
  balance?: Map<string, number>;
  deferred?: Proto[];
  outboxPublished?: boolean;
  failed?: string[];
};
type Context = {
  dir: string;
  record: SessionRecord;
  turn: number;
  tainted: boolean;
  taintSource: "direct" | "inherited" | null;
  agents: string[];
  releases: Map<string, () => void>;
  handoffDeadline?: number;
};
function base(context: Context): Record<string, unknown> {
  return {
    thread: context.record.project!.thread,
    turn: context.turn,
    casmId: context.record.casmId,
  };
}
function threadProblem(events: Event[], thread: string, dependency = false): string | null {
  if (!events.some((e) => e.kind === "thread.created" && e.thread === thread))
    return "unknown thread";
  if (
    events.some(
      (e) =>
        e.thread === thread &&
        (e.kind === "thread.failed" ||
          (e.kind === "thread.closed" && (!dependency || (e.from === COORD && !e.unchanged)))),
    )
  )
    return "thread is done or failed";
  return null;
}
function linked(events: Event[], a: string, b: string): boolean {
  return events.some(
    (e) =>
      e.kind === "thread.linked" && ((e.from === a && e.to === b) || (e.from === b && e.to === a)),
  );
}
function retainedChanges(record: SessionRecord | null): string | undefined {
  const tree = record?.worktree;
  if (!tree) {
    if (record?.mode === "in-place") {
      const dirty = repoGit(record.cwd, ["--no-optional-locks", "status", "--porcelain"]);
      if (dirty.status !== 0) return "作業場所の変更の有無を確認できません　" + record.cwd;
      if (dirty.stdout) return "作業場所に未コミットの変更があります　" + record.cwd;
    }
    if (record?.cloud?.branch) return "クラウドの作業ブランチを確認してください　" + record.cloud.branch;
    return;
  }
  const ref = tree.branch + " " + tree.head;
  if (tree.head !== tree.base || tree.commits > 0) return "作業ブランチに変更が残っています　" + ref;
  if (tree.error || tree.removed) return "変更の有無を確認できません　" + ref;
  const dirty = repoGit(tree.path, ["--no-optional-locks", "status", "--porcelain"]);
  const head = repoGit(tree.path, ["rev-parse", "HEAD"]);
  if (dirty.status !== 0 || head.status !== 0 || !head.stdout)
    return "変更の有無を確認できません　" + ref;
  if (dirty.stdout || head.stdout.trim() !== tree.base)
    return "作業ツリーに変更が残っています　" + tree.branch + " " + head.stdout.trim();
}

// The project lock serializes hub reservations and messages. Also exclude direct
// resume until the ledger write finishes. Never wait on a worker holding its lock.
function closeThread(
  context: Context,
  events: Event[],
  thread: string,
  reason: string,
  unchanged: boolean,
): NewEvent | string {
  const session = currentSession(events, thread);
  if (!session || session.role === "coordinator")
    return "このプロジェクトに対象スレッドがありません";
  if (events.some((e) => e.kind === "thread.closed" && e.thread === thread))
    return "既に閉じています";
  if (session.casmId && keyedLockHeld(context.dir, "launch:" + session.casmId))
    return "起動処理中です";
  if (approvedDelivery(events, thread)) return "納品中です";
  const queue = queueIndex(visible(events));
  if ([...queue.claims.values()].some((e) => e.thread === thread))
    return "配達または再開の処理中です";
  if (typeof session.handle === "string" && !context.releases.has(session.handle)) {
    try {
      context.releases.set(session.handle, acquireLock(context.dir, session.handle, true));
    } catch {
      return "実行中または再開中でセッションを確保できません";
    }
  }
  const lookup = recordLookup(context.dir);
  const view = deriveThread(events, thread, lookup);
  const record = view.casmId ? lookup(view.casmId) : null;
  if (unchanged) {
    if (!view.unchanged || !record || !view.handle)
      return "変更なしの完了報告とコミットのない作業ブランチが必要です";
    if (view.unchanged.blocker) return view.unchanged.blocker;
    if (!view.unchanged.report || view.unchanged.automatic)
      return "レビューと調査は hub が自動で閉じます";
    if (!unchangedWorktree(record, (context.handoffDeadline ??= handoffDeadline())))
      return "作業場所に変更があるか、起点との一致を確認できません";
    return {
      kind: "thread.closed",
      origin: "agent",
      thread,
      from: COORD,
      unchanged: true,
      reason,
      head: record.worktree!.head,
      turn: context.turn,
      casmId: context.record.casmId,
      tainted: context.tainted || view.tainted,
    };
  }
  if (record?.status === "running" || view.state !== "failed")
    return "失敗したスレッドだけを閉じられます。現在の状態は " + view.state;
  // Closing invalidates the grant, so its notice no longer needs delivery. An answer the
  // thread never took goes to the coordinator instead (missingRelays).
  const pending = view.undelivered.filter(
    (e) =>
      !(
        e.kind === "message" &&
        e.origin === "agent" &&
        e.from === COORD &&
        e.readAction === "grant" &&
        e.readThread === thread
      ) && !(e.kind === "card.answered" && e.relay !== undefined),
  );
  if (pending.length) {
    const seqs = pending
      .filter((e) => messageControl(e, queue, view, lookup).canReroute)
      .map((e) => e.seq);
    if (seqs.length)
      return (
        '未配達の入力があります。引き継ぐ場合は先に message.reroute で "waitDelivery":false を指定して移送してください。対象は ' +
        JSON.stringify(seqs)
      );
    return "未配達の入力があります。再試行や配達が済むまで閉じられません";
  }
  if (view.cards.some(isBlocking)) return "未回答のカードがあります";
  const retained =
    !record &&
    session.mode === "worktree" &&
    events.some(
      (e) => e.thread === thread && (e.kind === "thread.started" || e.kind === "turn.finished"),
    )
      ? "セッション記録がなく、作業ブランチの変更の有無を確認できません　" + session.casmId
      : retainedChanges(record);
  return {
    kind: "thread.closed",
    origin: "agent",
    thread,
    from: COORD,
    reason,
    turn: context.turn,
    casmId: context.record.casmId,
    tainted: context.tainted || view.tainted,
    ...(retained && { retained }),
  };
}

function appendTurn(context: Context, build: (events: Event[]) => NewEvent[]) {
  try {
    appendEvents(context.dir, context.record.project!.name, build);
  } finally {
    for (const release of context.releases.values()) release();
  }
}

// Only the coordinator consumes this notice. Its context is not a worker input.
function handoffNotice(context: Context) {
  return {
    ...base(context),
    origin: "agent" as const,
    from: COORD,
    ...(context.taintSource && { noticeTaintSource: context.taintSource }),
  };
}

function toEvent(proto: Proto, context: Context, events: Event[]): NewEvent | string | null {
  const { kind, ...fields } = proto;
  const common = {
    origin: "agent" as const,
    ...base(context),
    tainted: context.tainted,
    taintSource: context.taintSource,
  };
  const self = context.record.project!.thread;
  switch (kind) {
    case "ask":
      // Without the flag the thread goes on with the recommended option and the person may
      // overturn it later; only a step that cannot be undone waits for the answer.
      return { kind, ...common, ...fields, irreversible: fields.irreversible === true };
    case "ask.withdraw": {
      // Only the writer's own open question; another thread's card, the coordinator's (for a
      // thread), and the hub's gates stay. An answer recorded first wins over the withdrawal.
      const card = cardsOf(visible(events)).get(String(fields.card));
      if (card?.thread !== self || card.origin !== "agent") return "not your open card";
      if (card.answered !== null) return "card already answered";
      if (!isOpen(card)) return "not your open card";
      return {
        kind: "card.withdrawn",
        origin: "agent",
        ...base(context),
        card: card.card,
        reason: fields.reason,
      };
    }
    case "ask.remind": {
      // The coordinator may ask after any card; a thread only after its own.
      const card = cardsOf(visible(events)).get(String(fields.card));
      if (card === undefined || (self !== COORD && card.thread !== self)) return "unknown card";
      return { kind: "card.reminded", origin: "agent", ...base(context), card: card.card };
    }
    case "resolution.check": {
      const target = String(fields.about);
      if (!reviewerFor(events, self, target)) return "対象を after に指定した別の点検役が必要です";
      const view = deriveThread(events, target, recordLookup(context.dir));
      if (
        !suspended(events, target) ||
        view.delivery?.stage !== "review" ||
        view.delivery.head !== fields.head ||
        view.state !== "review_ready"
      )
        return "衝突解消後の最新の作業ブランチを指定してください";
      return { kind, ...common, ...fields };
    }
    case "post":
    case "progress":
    case "state":
    case "handoff":
      return { kind, ...common, ...fields };
    case "reply":
      if (fields.replyTo !== undefined && !events.some((e) => e.seq === fields.replyTo))
        return "unknown replyTo";
      return { kind, ...common, ...fields };
    case "thread.new": {
      const agent = fields.agent as string;
      if (agent === "auto") {
        if (fields.work === undefined || fields.size === undefined)
          return "auto needs work and size";
      } else {
        if (!context.agents.includes(agent)) return "agent not allowed";
        // Naming an agent bypasses the router's share of usage, so the ledger keeps why.
        if (fields.routeReason === undefined) return "named agent needs routeReason";
      }
      const after = (fields.after as string[] | undefined) ?? [];
      if (typeof fields.handoffFrom === "string") {
        const problem = linkProblem(events, fields.handoffFrom);
        if (problem) return problem;
        if (after.includes(fields.handoffFrom)) return "引き継ぎ元を after に指定できません";
      }
      for (const id of after) {
        const problem = threadProblem(events, id, true);
        if (problem !== null) return `after: ${problem}`;
      }
      return {
        kind: "thread.requested",
        ...common,
        // Reports inform this turn but are not themselves part of a new brief.
        // Keep this context for the cloud gate, including automatic routing.
        ...(context.taintSource === "inherited" && {
          externalContext: true,
          tainted: false,
          taintSource: null,
        }),
        thread: COORD,
        agent,
        ...(fields.hold === true && { hold: true, holdReason: fields.holdReason }),
        ...(typeof fields.handoffFrom === "string" && { handoffFrom: fields.handoffFrom }),
        title: fields.title,
        brief: fields.brief,
        // A review reads other branches and the shelf, which a read-only worker cannot reach.
        mode: fields.work === "review" ? "worktree" : (fields.mode ?? "worktree"),
        ...(after.length === 0 ? {} : { after }),
        workKind: fields.work,
        ...(fields.size === undefined ? {} : { size: fields.size }),
        ...(fields.model === undefined ? {} : { model: fields.model }),
        ...(fields.effort === undefined ? {} : { effort: fields.effort }),
        ...(fields.routeReason === undefined ? {} : { routeReason: fields.routeReason }),
      };
    }
    case "thread.handoff": {
      if (self !== COORD || context.record.project!.role !== "coordinator") return "調整役専用です";
      const thread = String(fields.thread);
      const to = String(fields.to);
      const links = handoffs(events);
      const problem = linkProblem(events, thread, to, links);
      if (problem) return problem;
      const prior = links.get(thread);
      if (
        prior?.to === to &&
        !events.some((e) => e.thread === thread && e.kind === "turn.finished" && e.seq > prior.seq)
      )
        return null;
      return { kind, ...handoffNotice(context), thread, to };
    }
    case "thread.close":
      if (self !== COORD || context.record.project!.role !== "coordinator") return "調整役専用です";
      if (pendingDiscard(events, String(fields.thread))) return "閉じる案を確認中です";
      if (typeof fields.handedTo === "string") {
        const thread = String(fields.thread);
        const problem = checkHandoff(
          context.dir,
          context.record.project!.name,
          events,
          thread,
          fields.handedTo,
          context.releases,
          (context.handoffDeadline ??= handoffDeadline()),
        );
        if (problem) return handoffNext(problem);
        return {
          ...handoffNotice(context),
          kind: "thread.closed",
          thread,
          handedTo: fields.handedTo,
          reason: fields.reason,
        };
      }
      return closeThread(
        context,
        events,
        String(fields.thread),
        String(fields.reason),
        fields.unchanged === true,
      );
    case "thread.sync": {
      if (self !== COORD || context.record.project!.role !== "coordinator") return "調整役専用です";
      const thread = String(fields.thread);
      const problem = threadProblem(events, thread);
      if (problem) return problem;
      const lookup = recordLookup(context.dir);
      const view = deriveThread(events, thread, lookup);
      const record = view.casmId && lookup(view.casmId);
      if (!record || record.cloud || !record.worktree?.head || record.worktree.removed)
        return "ローカルの作業ブランチが必要です";
      if (
        !waitingForSync(view) ||
        approvedDelivery(events, thread) ||
        view.delivery?.stage === "conflict" ||
        view.delivery?.stage === "updating"
      )
        return "hub か調整役を待って停止した作業ブランチだけ同期できます";
      return {
        kind,
        ...common,
        thread,
        from: COORD,
        worker: view.casmId,
        workerTurn: view.turns,
        head: record.worktree.head,
      };
    }
    case "thread.reviewed": {
      const thread = String(fields.thread);
      const problem = threadProblem(events, thread);
      if (problem) return problem;
      const view = deriveThread(events, thread, recordLookup(context.dir));
      if (!view.delivery?.head || fields.head !== view.delivery.head) return "stale review head";
      if (
        !["review", "integrated", "stopped"].includes(view.delivery.stage) ||
        ["working", "waiting", "failed", "blocked"].includes(view.state)
      )
        return "thread not ready";
      return {
        kind,
        origin: "agent",
        thread,
        from: COORD,
        casmId: context.record.casmId,
        turn: context.turn,
        head: fields.head,
        checks: fields.checks,
      };
    }
    case "verify.retry": {
      if (self !== COORD || context.record.project!.role !== "coordinator") return "調整役専用です";
      const thread = String(fields.thread);
      const problem = threadProblem(events, thread);
      if (problem) return problem;
      if (approvedDelivery(events, thread)) return "納品中です。別スレッドを起票してください";
      const lookup = recordLookup(context.dir);
      const view = deriveThread(events, thread, lookup);
      const tree = view.casmId ? lookup(view.casmId)?.worktree : null;
      const checked = retryProblem(
        events,
        view,
        String(fields.head),
        tree && !tree.removed ? tree.head : null,
        readConfig(context.dir, context.record.project!.name),
      );
      if (typeof checked === "string") return checked;
      return {
        kind,
        origin: "agent",
        ...base(context),
        from: COORD,
        about: thread,
        commit: fields.head,
        commandKey: checked.commandKey,
        // The failure this run is asked to repeat stays visible beside the retried result.
        failed: checked.failed.seq,
        reason: fields.reason,
        tainted: context.tainted,
      };
    }
    case "verify.prioritize": {
      if (self !== COORD || context.record.project!.role !== "coordinator") return "調整役専用です";
      const thread = String(fields.thread);
      const problem = threadProblem(events, thread);
      if (problem) return problem;
      if (!readConfig(context.dir, context.record.project!.name).verify)
        return "ホスト検査が未設定です";
      if (approvedDelivery(events, thread)) return "承認済みの納品の検査はすでに先に進みます";
      const lookup = recordLookup(context.dir);
      const view = deriveThread(events, thread, lookup);
      if (!view.casmId || !lookup(view.casmId)?.worktree) return "作業ブランチのないスレッドです";
      const started = events.findLast((e) => e.kind === "verify.started" && e.about === thread);
      if (
        started &&
        !events.some((e) => e.kind === "verify.finished" && e.started === started.seq)
      )
        return "このスレッドの検査はすでに動いています";
      return {
        kind,
        origin: "agent",
        thread,
        from: COORD,
        casmId: context.record.casmId,
        turn: context.turn,
        reason: fields.reason,
      };
    }
    case "thread.send": {
      if (approvedDelivery(events, String(fields.thread)))
        return "納品中です。別スレッドを起票してください";
      const problem = threadProblem(events, fields.thread as string);
      if (problem !== null) return problem;
      const lookup = recordLookup(context.dir);
      const view = deriveThread(events, String(fields.thread), lookup);
      if (view.state === "failed") {
        const reason = failedTurnProblem(events, view, view.casmId ? lookup(view.casmId) : null);
        if (reason) return reason;
      }
      return {
        kind: "message",
        origin: "agent",
        thread: fields.thread as string,
        text: fields.text,
        ...(fields.notice === true && { notice: true }),
        from: COORD,
        taintSource: context.taintSource === "direct" ? "inherited" : null,
        tainted: context.taintSource === "direct",
      };
    }
    case "send": {
      const to = fields.to as string;
      if (approvedDelivery(events, to))
        return "納品中です。調整役に別スレッドの起票を依頼してください";
      if (to === self) return "send to self";
      const problem = threadProblem(events, to);
      if (problem !== null) return problem;
      if (!linked(events, self, to)) return "no link to that thread";
      return {
        kind: "message",
        origin: "agent",
        thread: to,
        text: fields.text,
        from: self,
        taintSource: context.tainted ? "inherited" : null,
        tainted: context.tainted,
      };
    }
    case "memory.delete":
      return { kind: "memory.delete.requested", ...common, ...fields };
    case "memory.propose":
      return { kind: "memory.proposed", ...common, ...fields };
    case "memory.accept": {
      const proposal = events.find(
        (e) => e.seq === fields.proposal && e.kind === "memory.proposed",
      );
      if (proposal === undefined) return "unknown proposal";
      return { kind: "memory.accepted", ...common, proposal: fields.proposal };
    }
    case "memory.read":
      return memoryRead(context.dir, context.record.project!.name, String(fields.topic), base(context));
    case "ledger.read":
      if (self !== COORD || context.record.project!.role !== "coordinator") return "調整役専用です";
      // The answer is read at the next wake from the records before this one (ledger-lookup.ts).
      return {
        kind: LOOKUP_KIND,
        origin: "agent",
        ...base(context),
        // Not "seqs": other records use that name for deliveries and queue controls.
        ...(fields.seqs !== undefined && { lookupSeqs: fields.seqs }),
        ...(fields.query !== undefined && { query: fields.query }),
        ...(fields.thread !== undefined && { about: fields.thread }),
      };
    case "file.put":
      if (outboxPut(proto))
        return "一時出力を保存できません。worktree の .casm-outbox/ 内の通常ファイルを指定してください。";
      return putFromBranch(
        context.dir,
        context.record,
        fields.path as string,
        fields.from as string,
        context.tainted,
      );
    default:
      return "unknown kind";
  }
}
function rejection(context: Context, reason: string, bytes: number): NewEvent {
  return {
    kind: "protocol.rejected",
    origin: "agent",
    ...base(context),
    reason,
    bytes,
    ...(context.record.project!.role === "coordinator" &&
      reason !== "stale session" && { feedback: true }),
  };
}
function rejectOperation(context: Context, proto: Proto, reason: string): NewEvent {
  const event = rejection(context, reason, receivedBytes(proto));
  return proto.kind === "thread.close"
    ? { ...event, action: proto.kind, reason: proto.thread + "　" + reason }
    : {
        ...event,
        action: proto.kind,
        ...(proto.kind === "thread.send" && { target: proto.thread }),
      };
}
function stale(events: Event[], record: SessionRecord): boolean {
  const session = currentSession(events, record.project!.thread);
  return session === null || session.casmId !== record.casmId;
}
// Under the ledger lock, a hook that handed off its text is either still claimed
// on disk or already recorded as delivered. An untouched inbox does not count.
function inheritHook(context: Context, events: Event[]) {
  if (context.tainted || context.record.project!.role === "coordinator") return;
  const {
    dir,
    record: { casmId },
    turn,
  } = context;
  if (
    events.some(
      (e) =>
        e.kind === "delivered" &&
        e.steered &&
        e.casmId === casmId &&
        e.turn === turn &&
        e.tainted === true,
    ) ||
    names(dir).some((name) => {
      if (CLAIMED.exec(name)?.groups?.casmId !== casmId) return false;
      const inbox = readJson<Inbox>(join(steerDir(dir), name));
      return inbox?.turn === turn && inbox.tainted;
    })
  ) {
    context.tainted = true;
    context.taintSource = "inherited";
  }
}
// Resolve each receipt once, even if only a prefix of a ledger append survived.
function deferredMemory(events: Event[]): Event[] {
  const pending = new Map<number, Event>();
  for (const event of events) {
    if (event.v !== LEDGER_VERSION || event.thread !== COORD) continue;
    if (event.kind === "memory.deferred") pending.set(event.seq, event);
    if (typeof event.memoryReceipt === "number") pending.delete(event.memoryReceipt);
  }
  return [...pending.values()];
}

function resolveMemory(receipt: Event, context: Context, stopped?: string): NewEvent {
  const proto = receipt.operation as Proto;
  if (proto.kind !== "memory.delete" && proto.kind !== "memory.propose")
    throw new Error("Invalid deferred memory operation");
  const event =
    stopped && proto.kind === "memory.delete"
      ? rejectOperation(context, proto, `${stopped}で記憶「${proto.topic}」の削除を中止しました`)
      : toEvent(proto, context, []);
  if (!event || typeof event === "string") throw new Error("Invalid deferred memory operation");
  return { ...event, memoryReceipt: receipt.seq };
}

// An orphaned turn need not have been added to record.turns before a resume.
function sameTurn(receipt: Event, record: SessionRecord): boolean {
  return (
    receipt.casmId === record.casmId &&
    receipt.turn === record.turns.length + 1 &&
    receipt.started === record.turnStartedAt
  );
}

export function recoverDeferredMemory(dir: string, project: string, events: Event[]): void {
  const lookup = recordLookup(dir);
  const stopped = new Map<number, SessionRecord>();
  for (const receipt of deferredMemory(events)) {
    const record = lookup(receipt.casmId as string);
    if (!record || (record.status === "running" && sameTurn(receipt, record))) continue;
    stopped.set(receipt.seq, record);
  }
  if (!stopped.size) return;
  // The supervisor may have finished since the hub read the ledger. Recheck under lock.
  appendEvents(dir, project, (latest) =>
    deferredMemory(latest).flatMap((receipt) => {
      const record = stopped.get(receipt.seq);
      if (!record) return [];
      // The final taint is unknown. Keep the mark even if the last live line was clean.
      const context = contextOf(dir, record, true);
      context.turn = receipt.turn as number;
      return [resolveMemory(receipt, context, "管理プロセスの停止")];
    }),
  );
}

function eventsFor(
  context: Context,
  events: Event[],
  parsed: ReturnType<typeof readLines>,
  { defer, interrupted }: { defer?: Proto[]; interrupted?: boolean } = {},
): NewEvent[] {
  if (stale(events, context.record))
    return parsed.seen.map((bytes) => rejection(context, "stale session", bytes));
  inheritHook(context, events);
  const receipts =
    context.record.project!.role === "coordinator"
      ? deferredMemory(events).filter((receipt) => sameTurn(receipt, context.record))
      : [];
  let holding = receipts.length > 0;
  const out: NewEvent[] = defer
    ? []
    : receipts.map((receipt) => resolveMemory(receipt, context, interrupted ? "割り込み" : undefined));
  // Hub notices follow the turn's own events, so the replay below sees only those.
  const notices: NewEvent[] = [];
  const firstSeq = (events.at(-1)?.seq ?? 0) + 1;
  for (const proto of parsed.events) {
    // Apply earlier queue and close decisions to this append only. Every handler
    // sees the same state as if the preceding line had arrived live.
    const previous = out.at(-1);
    if (
      previous &&
      firstSeq + out.length - 1 > (events.at(-1)?.seq ?? 0) &&
      [
        "message",
        "thread.requested",
        "thread.handoff",
        "message.rerouted",
        "message.withdrawn",
        "thread.closed",
        "read.revoked",
      ].includes(previous.kind)
    )
      events = events.concat({
        ...previous,
        v: LEDGER_VERSION,
        seq: firstSeq + out.length - 1,
        at: new Date().toISOString(),
      });
    if (proto.kind === "thread.new" && (proto.hold === true || proto.holdReason !== undefined)) {
      try {
        if (proto.hold !== true) throw new Error("holdReason needs hold");
        requireHoldSupport(context.dir);
        holdReason(proto.holdReason);
      } catch (error) {
        out.push(rejectOperation(context, proto, errorMessage(error as Error)));
        continue;
      }
    }
    if (proto.kind === "thread.proposeClose" || proto.kind === "thread.hold" || proto.kind === "hold.request") {
      const binding = context.record.project!;
      try {
        const self = proto.kind === "hold.request";
        if (self) {
          if (binding.role !== "thread" || binding.thread === COORD)
            throw new Error("作業スレッド専用です");
        } else if (binding.thread !== COORD || binding.role !== "coordinator")
          throw new Error("調整役専用です");
        requireHoldSupport(context.dir);
        const target = self ? binding.thread : String(proto.thread);
        const actor = {
          from: binding.thread,
          origin: "agent",
          casmId: context.record.casmId,
          turn: context.turn,
        } as const;
        const changes = proto.kind === "thread.proposeClose"
          ? proposeDiscard(context.dir, binding.name, events, target, proto.reason, actor)
          : holdEvents(events, target, proto.reason, actor);
        for (const change of changes) {
          events = events.concat({
            ...change,
            v: LEDGER_VERSION,
            seq: firstSeq + out.length,
            at: new Date().toISOString(),
          });
          out.push(change);
        }
      } catch (error) {
        out.push(rejectOperation(context, proto, errorMessage(error as Error)));
      }
      continue;
    }
    if (proto.kind.startsWith("read.")) {
      const binding = context.record.project!;
      const result = readOperation(context.dir, binding.name, binding.thread, proto, events);
      out.push(
        typeof result === "string"
          ? rejectOperation(context, proto, result)
          : { ...result, casmId: context.record.casmId, turn: context.turn },
      );
      continue;
    }
    if (
      proto.kind === "message.reroute" &&
      proto.waitDelivery !== false &&
      deriveThread(events, String(proto.thread), recordLookup(context.dir)).state === "failed"
    ) {
      if (proto.waitDelivery === true) {
        out.push(
          rejectOperation(
            context,
            proto,
            '失敗したスレッドの納品は待てません。"waitDelivery":false を指定してください',
          ),
        );
        continue;
      }
      proto.waitDelivery = false;
    }
    if (proto.kind === "commit" || proto.kind === "pr") {
      defer?.push(proto);
      continue;
    }
    // A later external read can still taint a deletion. Only writes following
    // such a request need to wait with it to preserve memory operation order.
    if (defer && (proto.kind === "memory.delete" || (holding && proto.kind === "memory.propose"))) {
      holding = true;
      out.push({
        kind: "memory.deferred",
        origin: "hub",
        ...base(context),
        started: context.record.turnStartedAt,
        operation: proto,
      });
      continue;
    }
    if (defer && (proto.kind === "file.put" || proto.kind === "preview.request")) {
      defer.push(proto);
      continue;
    }
    if (proto.kind === "preview.request") {
      const { record } = context;
      const thread = record.project!.thread;
      if (record.mode !== "worktree" || !record.worktree || record.agent === "claude-cloud") {
        out.push(rejectOperation(context, proto, "途中撮影はローカルの worktree 専用です"));
        continue;
      }
      if (out.some((e) => e.kind === "preview.requested")) continue;
      const previous = events.findLast((e) => e.thread === thread && e.kind === "preview.requested");
      if (previous && !events.some((e) => e.kind === "preview.finished" && e.request === previous.seq)) {
        out.push(
          rejectOperation(
            context,
            proto,
            "前の撮影依頼が終わっていないため受け付けません。前の結果を待ってから依頼してください",
          ),
        );
        continue;
      }
      out.push({
        ...base(context),
        kind: "preview.requested",
        origin: "agent",
        commit: record.worktree.error ? null : record.worktree.head,
        setting: events.findLast((e) => e.kind === "verify.changed")?.seq ?? null,
      });
      continue;
    }
    if (proto.kind === "message.reroute" || proto.kind === "message.withdraw") {
      try {
        const input = queueAction(
          proto.kind === "message.reroute" ? "reroute" : "withdraw",
          proto.seqs,
          proto.waitDelivery,
        );
        if (out.some((e) => Array.isArray(e.seqs) && e.seqs.some((n) => input.seqs.includes(n))))
          throw new Error("duplicate message control");
        out.push(
          queueOperation(
            context.dir,
            context.record.project!.name,
            events,
            String(proto.thread),
            input,
            {
              origin: "agent",
              casmId: context.record.casmId,
              turn: context.turn,
              tainted: context.tainted,
            },
          ),
        );
      } catch (error) {
        out.push(
          rejection(
            context,
            errorMessage(error as Error),
            receivedBytes(proto),
          ),
        );
      }
      continue;
    }
    let event = toEvent(proto, context, events);
    if (event === null) continue;
    if (typeof event !== "string" && Array.isArray(proto.readPaths)) {
      const pins = pinReadPaths(
        context.dir,
        context.record.project!.name,
        events,
        event,
        proto.readPaths,
      );
      if (typeof pins === "string") event = pins;
      else {
        event.readPins = pins;
        event.tainted = true;
        event.taintSource = "inherited";
      }
    }
    if (typeof event !== "string" && Array.isArray(proto.files) && proto.files.length) {
      try {
        event.attachments = snapshotAttachments(
          context.dir,
          context.record.project!.name,
          proto.files,
          "shelf",
        );
        event.tainted = true;
        event.taintSource = "inherited";
      } catch (error) {
        event = errorMessage(error as Error);
      }
    } else if (
      typeof event !== "string" &&
      event.kind === "thread.requested" &&
      event.workKind === "review" &&
      Array.isArray(event.after)
    ) {
      // A review starts with the screenshots of what it reviews; a worker may not reach the shelf.
      const lookup = recordLookup(context.dir);
      const taintByThread = new Map<string, boolean>();
      for (const thread of event.after as string[])
        taintByThread.set(thread, deriveThread(events, thread, lookup).tainted);
      const { images, skipped } = reviewImages(events, taintByThread, MAX_ATTACHMENTS);
      if (skipped.length) {
        event.brief = `${event.brief}\n\n[casm hub] 外部資料を参照したスレッドの画像は自動添付から外しました。調整役が依頼時に files で指定すると、外部資料として渡せます。`;
        // files is the coordinator's to give, so the coordinator hears of the skip as well.
        notices.push({
          kind: "review.images.skipped",
          origin: "hub",
          thread: COORD,
          about: firstSeq + out.length,
          title: event.title,
          skipped,
        });
      }
      try {
        if (images.length)
          event.attachments = snapshotAttachments(
            context.dir,
            context.record.project!.name,
            images,
            "shelf",
          );
      } catch {
        // A missing or changed shelf file only leaves the review without the pictures.
      }
    }
    if (typeof event === "string") out.push(rejectOperation(context, proto, event));
    else out.push(event);
  }
  for (const rejected of parsed.rejected)
    out.push({
      ...rejection(context, rejected.reason, rejected.bytes),
      ...(rejected.action && { action: rejected.action }),
    });
  if (parsed.feedback) {
    const { casmId, project } = context.record;
    out.push(
      ...feedbackReceipt(
        context.dir,
        events,
        {
          casmId,
          turn: context.turn,
          sourceThread: project!.thread,
        },
        parsed.feedback,
      ),
    );
  }
  out.push(...notices);
  return out;
}
function contextOf(
  dir: string,
  record: SessionRecord,
  tainted: boolean,
  direct = tainted,
): Context {
  const config = readConfig(dir, record.project!.name);
  return {
    dir,
    record,
    turn: record.turns.length + 1,
    tainted,
    taintSource: direct ? "direct" : tainted ? "inherited" : null,
    agents: config.agents,
    releases: new Map(),
  };
}

// Only successful live writes reserve occurrences against the final answer.
export function ingestLive(
  dir: string,
  record: SessionRecord,
  text: string,
  tainted: boolean,
  budget: Budget,
  live: LiveLines,
  direct = tainted,
): boolean {
  const balance = new Map(live.balance);
  const lines = splitLines(text).filter((line) =>
    payloadOf(record.project!.role === "thread" ? line.trimStart() : line) !== null,
  );
  try {
    const taken: string[] = [];
    const trial = { ...budget };
    const parsed = readLines(lines, record.project!.role, trial, { balance, taken });
    if (!taken.length) {
      live.balance = balance;
      return true;
    }
    const context = contextOf(dir, record, tainted, direct);
    const defer = [...(live.deferred ?? [])];
    appendTurn(context, (events) => eventsFor(context, events, parsed, { defer }));
    if (defer.length) live.deferred = defer;
    budget.lines = trial.lines;
    budget.bytes = trial.bytes;
    live.balance = balance;
    for (const payload of taken) {
      live.set(payload, (live.get(payload) ?? 0) + 1);
    }
    return true;
  } catch {
    // Retain the original occurrences. A later successful spelling may cover
    // one of them, so pairing failed lines now would count the pair twice.
    for (const line of lines) (live.failed ??= []).push(line);
    return false;
  }
}

// Match echoes by occurrence, after successful live writes have had first claim.
// Never replay a missing action: the failed write may already have had side effects.
function failedLiveLines(live: LiveLines, remaining: string[]) {
  const echoes = new Map<string, number>();
  for (const key of remaining) echoes.set(key, (echoes.get(key) ?? 0) + 1);
  const take = matcher({ balance: new Map(live.balance), echoes });
  return (live.failed ?? []).flatMap((line) => {
    if (!take(line)) return [];
    let ask = false;
    try {
      const raw = payloadOf(line);
      ask = raw !== null && JSON.parse(raw)?.kind === "ask";
    } catch {
      // Invalid JSON was also lost before validation.
    }
    const reason = ask ? "ask: live ingest failed" : "live ingest failed";
    return [{ reason, bytes: Buffer.byteLength(line) }];
  });
}

const outboxPut = (p: Proto) => p.kind === "file.put" && String(p.from).startsWith(".casm-outbox/");

// Preview with the same budget and echo matching as final ingest. Only outbox
// puts need the live tree. Regular puts still wait for the new Git snapshot.
export function snapshotLines(text: string | null, budget: Budget, live: LiveLines) {
  const final = readLines(
    splitLines(text ?? ""),
    "thread",
    { ...budget },
    {
      echoes: new Map(live),
    },
  );
  return [...(live.deferred ?? []), ...final.events].filter(
    (p) => p.kind === "commit" || p.kind === "pr" || outboxPut(p),
  );
}

export function publishOutbox(
  dir: string,
  record: SessionRecord,
  drafts: Proto[],
  live: LiveLines,
  tainted: boolean,
) {
  const puts = drafts.filter(outboxPut);
  if (!puts.length || record.project?.role !== "thread") return;
  const context = contextOf(dir, record, tainted);
  appendTurn(context, (events) => {
    if (stale(events, record)) return [];
    inheritHook(context, events);
    return puts.map((put) => {
      const result = putFromBranch(
        dir,
        record,
        String(put.path),
        String(put.from),
        context.tainted,
        "outbox",
      );
      return typeof result === "string" ? rejectOperation(context, put, result) : result;
    });
  });
  live.outboxPublished = true;
}

// A statement of a current wait is a hint, never a protocol error or a new question.
// Restrict it to the worker's own report, not quotes or arbitrary mentions of cards.
function reportsCardWait(event: NewEvent): boolean {
  const text = event.kind === "post" ? event.text : event.kind === "state" ? event.reason : null;
  if (typeof text !== "string") return false;
  const human = event.state === "blocked" && event.waitFor === "human";
  const sent = /(?:質問カード|カード|ask)を(?:\s*[0-9０-９]+\s*件)?(?:出し|送り|送信し)/u.test(text);
  return text.split(/[。！？\n、]/u).some((part) => {
    const clause = part.trim().replace(/^(?:現在は?|引き続き|私は|こちらは)\s*/u, "");
    const target =
      /^(?:質問カード|カード|ask)(?:\s*[0-9０-９]+\s*件)?(?:への|の|に対する)?\s*/u;
    if (!target.test(clause) && !human && !sent) return false;
    const rest = clause.replace(target, "").replace(/^(?:本人|ユーザー)(?:から)?の/u, "");
    return /^(?:答え|回答|返答|返事)(?:待ち(?:です|のまま)?|を待(?:っています|っている|ちます|つ))$/u.test(
      rest,
    );
  });
}

function missingCardNotice(context: Context, events: Event[], pending: NewEvent[]): NewEvent[] {
  const { thread, role } = context.record.project!;
  if (role !== "thread") return [];
  const mine = (e: NewEvent) => e.thread === thread && e.casmId === context.record.casmId;
  const waiting = (e: NewEvent) =>
    mine(e) && e.turn === context.turn && e.origin === "agent" && reportsCardWait(e);
  const seq = events.at(-1)?.seq ?? 0;
  const index = pending.findLastIndex(waiting);
  const report = index >= 0 ? seq + index + 1 : events.findLast(waiting)?.seq;
  if (report === undefined) return [];
  // Do not start an autonomous wake loop if the worker repeats its report.
  if (events.some((e) => mine(e) && e.cardWaitNotice === true && e.turn === context.turn - 1))
    return [];
  const at = new Date().toISOString();
  const all = events.concat(
    pending.map((e, i) => ({ ...e, v: LEDGER_VERSION, seq: seq + i + 1, at })),
  );
  for (const card of cardsOf(visible(all)).values()) {
    if (card.thread !== thread || card.origin !== "agent") continue;
    if (isOpen(card) || (card.answered?.seq ?? 0) > report || (card.withdrawn ?? 0) > report)
      return [];
  }
  return [
    {
      kind: "message",
      origin: "hub",
      ...base(context),
      from: "hub",
      cardWaitNotice: true,
      text: "回答待ちとの報告がありましたが、ターン終了時にこのスレッドが出した未回答の質問カードはありません。回答や取り下げが済んでいないか確かめ、まだ質問が必要なら ask を出してください。",
      tainted: context.tainted,
    },
  ];
}

export function ingestTurn(
  dir: string,
  record: SessionRecord,
  text: string | null,
  status: "done" | "failed" | "interrupted",
  reason: string | null,
  tainted: boolean,
  options: {
    direct?: boolean;
    inherited?: boolean;
    budget?: Budget;
    live?: LiveLines;
    usage?: { contextTokens: number } | null;
    taintBasis?: TaintBasisInput;
  } = {},
): IngestResult {
  const binding = record.project!;
  const interrupted = status === "interrupted";
  const remaining: string[] = [];
  const parsed = readLines(
    interrupted ? [] : splitLines(text ?? ""),
    binding.role,
    options.budget ?? { lines: 0, bytes: 0 },
    { echoes: new Map(options.live), taken: remaining },
  );
  if (options.live?.failed) parsed.rejected.push(...failedLiveLines(options.live, remaining));
  // After snapshot, replay deferred operations with the final taint and session checks.
  const deferred = interrupted ? undefined : options.live?.deferred;
  if (deferred) {
    parsed.events.unshift(...deferred);
    parsed.seen.unshift(...deferred.map(receivedBytes));
  }
  if (options.live?.outboxPublished) parsed.events = parsed.events.filter((p) => !outboxPut(p));
  try {
    const context = contextOf(dir, record, tainted, options.direct);
    appendTurn(context, (events) => {
      if (stale(events, record)) return eventsFor(context, events, parsed);
      // Forced cancellation can call ingestTurn without the supervisor's live taint.
      if (interrupted && !options.live && deferredMemory(events).some((e) => sameTurn(e, record))) {
        context.tainted = true;
        context.taintSource = "direct";
      }
      const pending = eventsFor(context, events, parsed, { interrupted });
      // Include live rejections. Don't loop if the correction is itself rejected.
      if (status === "done" && binding.role === "thread") {
        const mine = (e: NewEvent) => e.thread === binding.thread && e.casmId === record.casmId;
        const current = [...events, ...pending].filter((e) => mine(e) && e.turn === context.turn);
        if (
          current.some((e) => e.kind === "protocol.rejected" && String(e.reason).startsWith("human wait: ")) &&
          !current.some((e) => e.kind === "state") &&
          !events.some((e) => mine(e) && e.humanWaitCorrection && e.turn === context.turn - 1)
        )
          pending.push({
            kind: "message",
            origin: "hub",
            ...base(context),
            from: "hub",
            humanWaitCorrection: true,
            tainted: context.tainted,
            text: "本人待ちの報告を受理できませんでした。拒否理由に沿って state を書き直してください。",
          });
      }
      return [
        ...pending,
        ...(status === "done" ? missingCardNotice(context, events, pending) : []),
        {
          kind: "turn.finished",
          origin: "hub",
          ...base(context),
          status,
          ...(reason === null ? {} : { reason: reason.slice(0, 500) }),
          ...(options.usage ? { usage: options.usage } : {}),
          // The branch after this turn's snapshot (null without a branch), so a later turn that
          // only answered a message can be told apart from one that moved the work.
          head: record.worktree?.head ?? record.cloud?.head ?? null,
          tainted: context.tainted,
          taintSource: context.taintSource,
          ...(options.inherited && { inherited: true }),
          ...(context.taintSource === "direct" &&
            options.taintBasis && { taintBasis: ledgerBasis(options.taintBasis) }),
        },
      ];
    });
    return {
      result: text === null || status === "interrupted" ? null : parsed.rest,
      note: null,
      ok: true,
    };
  } catch (error) {
    return {
      result: text,
      note: `project ingest failed: ${errorMessage(error as Error)}`.slice(0, 500),
      ok: false,
    };
  }
}
