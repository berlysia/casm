import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { queueIndex } from "./queue-state.ts";
import { acquireLock, failure, keyedLockHeld, saveRecord } from "../state.ts";
import { workBranches } from "./branch.ts";
import { deriveThread, isOpen } from "./derive.ts";
import { endpoint, pushWithLease } from "./delivery.ts";
import { approvedDelivery } from "./delivery-state.ts";
import { pendingDiscard } from "./discard-state.ts";
import { git, repoGit, resumeLocationProblem } from "./git.ts";
import { holdEvents, holdReason } from "./hold.ts";
import type { Proof } from "./human.ts";
import {
  appendEvents,
  COORD,
  readConfig,
  readEvents,
  requireActiveProject,
  type Event,
  type NewEvent,
} from "./store.ts";
import { recordLookup } from "./thread.ts";
import { verifyOf } from "./verify.ts";

function target(dir: string, project: string, events: Event[], thread: string) {
  const lookup = recordLookup(dir);
  const view = deriveThread(events, thread, lookup);
  const record = view.casmId && lookup(view.casmId);
  const tree = record && record.worktree;
  const config = readConfig(dir, project);
  if (
    !record ||
    !tree ||
    record.mode !== "worktree" ||
    record.cloud ||
    tree.error ||
    tree.cloudConflict ||
    tree.removed ||
    record.project?.name !== project ||
    record.project.thread !== thread ||
    record.project.role !== "thread" ||
    record.casmId !== view.casmId ||
    !view.handle ||
    view.handle !== record.aliases[0] ||
    tree.path !== join(realpathSync(dir), "worktrees", record.casmId) ||
    tree.branch === config.defaultBranch ||
    tree.branch === config.release?.integration ||
    tree.branch === config.release?.verified ||
    view.targetRef === "refs/heads/" + tree.branch ||
    !workBranches(record.casmId).includes(tree.branch) ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tree.head)
  )
    throw failure(4, "対象の作業ブランチを確認できません");
  if (
    keyedLockHeld(dir, "launch:" + record.casmId) ||
    [...queueIndex(events).claims.values()].some((e) => e.thread === thread) ||
    events.some((e) => e.thread === thread && e.kind === "thread.closed") ||
    view.state === "done" ||
    record.status === "running" ||
    view.state === "working" ||
    view.state === "waiting" ||
    view.undelivered.length ||
    view.cards.some(isOpen) ||
    verifyOf(events, thread)?.state === "running" ||
    approvedDelivery(events, thread)
  )
    throw failure(4, "実行・検査・納品中、未処理の入力がある案件、終了済みの案件は対象外です");
  return { record, tree, handle: view.handle, held: view.deliveryHold };
}

function localCheck(tree: ReturnType<typeof target>["tree"], env: NodeJS.ProcessEnv) {
  const { repo, branch, path, head } = tree;
  const ref = "refs/heads/" + branch;
  if (
    repoGit(repo, ["symbolic-ref", "-q", ref], env).status !== 1 ||
    git(repo, ["rev-parse", "--verify", ref], env) !== head ||
    git(path, ["rev-parse", "HEAD"], env) !== head ||
    git(path, ["symbolic-ref", "HEAD"], env) !== ref ||
    git(
      path,
      ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"],
      env,
    ) ||
    repoGit(path, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], env).status !== 1
  )
    throw failure(4, "作業ブランチか作業場所が変わりました");
}

export function proposeDiscard(
  dir: string,
  project: string,
  events: Event[],
  thread: string,
  reason: unknown,
  actor: { origin: "agent"; from: string; casmId: string; turn: number },
): NewEvent[] {
  if (actor.from !== COORD || !holdReason(reason)) throw failure(2, "調整役と理由が必要です");
  if (pendingDiscard(events, thread)) throw failure(4, "閉じる案を確認中です");
  const { record, tree, held } = target(dir, project, events, thread);
  if (resumeLocationProblem(record)) throw failure(4, "作業場所を確認できません");
  localCheck(tree, process.env);
  const { remoteId } = endpoint(tree.repo, process.env);
  return [
    ...(held ? [] : holdEvents(events, thread, reason, actor)),
    {
      ...actor,
      kind: "discard.proposed",
      thread,
      reason,
      session: record.casmId,
      branch: tree.branch,
      head: tree.head,
      repo: tree.repo,
      remoteId,
    },
  ];
}

function inspect(
  dir: string,
  project: string,
  events: Event[],
  proposal: Event,
  env: NodeJS.ProcessEnv,
) {
  const current = target(dir, project, events, proposal.thread!);
  const { tree, record, held } = current;
  if (
    !held ||
    proposal.session !== record.casmId ||
    proposal.head !== tree.head ||
    proposal.branch !== tree.branch ||
    proposal.repo !== tree.repo ||
    resumeLocationProblem(record)
  )
    throw failure(4, "閉じる案の対象が変わりました。却下して再提案してください");
  localCheck(tree, env);
  const { remoteId } = endpoint(tree.repo, env);
  if (proposal.remoteId !== remoteId || (!remoteId && git(tree.repo, ["remote"], env)))
    throw failure(4, "リモートの接続先を確認できません");
  const ref = "refs/heads/" + tree.branch;
  if (remoteId) {
    const remoteDefault = git(tree.repo, ["ls-remote", "--symref", "origin", "HEAD"], env);
    if (
      !remoteDefault.startsWith("ref: refs/heads/") ||
      remoteDefault.startsWith("ref: " + ref + "\t")
    )
      throw failure(4, "リモートの既定ブランチと区別できません");
  }
  const remote = remoteId ? git(tree.repo, ["ls-remote", "--refs", "origin", ref], env) : "";
  if (remote && remote !== tree.head + "\t" + ref)
    throw failure(4, "リモートの作業ブランチが変わりました");
  return { ...current, remote, ref };
}

export function discardSnapshot(dir: string, project: string, item: Event, env = process.env) {
  return inspect(dir, project, readEvents(dir, project), item, env).remote;
}

export function decideDiscard(
  dir: string,
  project: string,
  thread: string,
  proposal: unknown,
  approve: boolean,
  proof: Proof,
  env = process.env,
  signedRemote?: string,
) {
  requireActiveProject(dir, project);
  return appendEvents(dir, project, (events) => {
    const item = pendingDiscard(events, thread);
    if (!item || item.kind !== "discard.proposed" || item.seq !== proposal)
      throw failure(4, "閉じる案が変わりました");
    const action = { ...proof, thread, proposal, origin: "human" as const };
    if (!approve) return [{ ...action, kind: "discard.rejected" }];
    if (proof.assurance !== "passkey") throw failure(2, "承認には passkey が必要です");
    const { remote } = inspect(dir, project, events, item, env);
    if (signedRemote !== remote) throw failure(4, "確認中にリモートの作業ブランチが変わりました");
    return [{ ...action, kind: "discard.approved", head: item.head, remote }];
  })[0]!;
}

// Only the hub owns deletion. Serialize the last check and close with messages,
// hold changes and other decisions, and exclude worker resumes throughout.
export function resumeDiscards(dir: string, project: string, env: NodeJS.ProcessEnv) {
  const snapshot = readEvents(dir, project);
  for (const approval of snapshot) {
    if (
      approval.kind !== "discard.approved" ||
      approval.origin !== "human" ||
      approval.assurance !== "passkey" ||
      !approval.thread ||
      pendingDiscard(snapshot, approval.thread) !== approval
    )
      continue;
    const thread = approval.thread;
    const view = deriveThread(snapshot, thread, recordLookup(dir));
    let release: (() => void) | undefined;
    try {
      if (view.handle) release = acquireLock(dir, view.handle, true);
    } catch {
      continue;
    }
    try {
      appendEvents(dir, project, (events) => {
        if (pendingDiscard(events, thread)?.seq !== approval.seq) return [];
        const item = events.find(
          (e) =>
            e.seq === approval.proposal &&
            e.thread === thread &&
            e.kind === "discard.proposed" &&
            e.from === COORD &&
            e.origin === "agent",
        );
        try {
          if (!release || !item || item.head !== approval.head)
            throw failure(4, "承認対象が変わりました");
          const { record, tree, remote, ref, handle } = inspect(dir, project, events, item, env);
          if (handle !== view.handle || remote !== approval.remote)
            throw failure(4, "承認後に作業ブランチが変わりました");
          const { repo, path, head } = tree;
          localCheck(tree, env);
          if (endpoint(repo, env).remoteId !== item.remoteId)
            throw failure(4, "承認後に接続先が変わりました");
          if (remote) pushWithLease(repo, ref, head, "", env);
          if (item.remoteId && git(repo, ["ls-remote", "--refs", "origin", ref], env))
            throw failure(4, "リモートの作業ブランチが残っています");
          localCheck(tree, env);
          git(repo, ["worktree", "remove", path], env);
          if (
            existsSync(path) ||
            git(repo, ["worktree", "list", "--porcelain"], env)
              .split("\n")
              .includes("branch " + ref)
          )
            throw failure(4, "作業場所が残っています");
          git(repo, ["update-ref", "--no-deref", "-d", ref, head], env);
          if (
            repoGit(repo, ["show-ref", "--verify", "--quiet", ref], env).status !== 1 ||
            (item.remoteId && git(repo, ["ls-remote", "--refs", "origin", ref], env))
          )
            throw failure(4, "作業ブランチが残っています");
          tree.removed = true;
          saveRecord(dir, record);
          return [
            {
              kind: "thread.closed",
              origin: "hub",
              thread,
              verdict: "discarded",
              approval: approval.seq,
              head,
              cleaned: true,
              reason: item.reason,
            },
          ];
        } catch {
          return [
            {
              kind: "discard.stopped",
              origin: "hub",
              thread,
              approval: approval.seq,
              reason:
                "閉じる処理を停止しました。作業場所とローカル・リモートのブランチを確認してください",
            },
          ];
        }
      });
    } finally {
      release?.();
    }
  }
}
