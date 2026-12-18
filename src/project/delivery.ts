import { pendingDiscard } from "./discard-state.ts";
import { workBranches } from "./branch.ts";
import type { SshGate } from "./ssh-watch.ts";
// Only the hub may advance a signed snapshot through a verified base sync.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createWorktree } from "../worktree.ts";
import { mergePullRequest, pullMergeCommit } from "./pull-request.ts";
import { acquireLock, failure, readRecord, saveRecord, waitFailure } from "../state.ts";
import type { Failure, SessionRecord } from "../state.ts";
import { defaultBranch, git, isSshLocked, hasOrigin, latestBase, repoGit } from "./git.ts";
import { append, appendEvents, autoAuthorized, readConfig, readEvents } from "./store.ts";
import type { Event, NewEvent } from "./store.ts";
import { recordLookup, threadView } from "./thread.ts";
import { HOST_CHECK_WAIT } from "./host-check.ts";
import {
  approvedHeadVerify,
  needsVerifyApproval,
  integrationVerify,
  verifiedFor,
  verifyConfig,
  verifyConfigInvalid,
  VERIFY_CONFIG_INVALID,
  verifyKey,
  verifyOf,
} from "./verify.ts";
import { READ_ONLY_CONFLICT, type DeliveryPlan, type ThreadView } from "./types.ts";
import type { Proof } from "./human.ts";
import {
  pendingInputReason,
  approvedDelivery,
  breaksSync,
  pendingApprovals,
  preparationWait,
} from "./delivery-state.ts";
import { assessment, staleResolution, suspended } from "./resolution.ts";
import { returnWork, returned } from "./review-hook.ts";
import { deliveryGate, isOpen, reviewReport, waitingForSync } from "./derive.ts";
import { contentMerged } from "./content-merged.ts";
import {
  changedFiles,
  destinationOf,
  orderApprovals,
  orderPending,
  worktreeCandidate,
} from "./delivery-order.ts";
import { automaticBlock, deriveThread } from "./derive.ts";
import { fallbackSubject, publication, pullBody } from "./change-message.ts";
import {
  candidateDiff,
  mechanicalBaseSync,
  canMechanicalSync,
  inspectCandidate,
  mergeConflicts,
  integrate,
  mergeCommit as createMerge,
} from "./adopt.ts";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const sourceRef = (plan: DeliveryPlan) => "refs/heads/" + plan.branch;

export function endpoint(repo: string, env: NodeJS.ProcessEnv) {
  if (!hasOrigin(repo, env)) return { remote: null, remoteId: null };
  const url = git(repo, ["remote", "get-url", "origin"], env);
  if (git(repo, ["remote", "get-url", "--push", "--all", "origin"], env) !== url)
    throw failure(4, "origin の fetch 先と push 先が異なります");
  return { remote: url.replace(/(https?:\/\/)[^/@]+@/i, "$1"), remoteId: sha(url) };
}

// A thread whose worker record was pruned (or never written) has nothing to deliver.
function readRecordIfPresent(dir: string, casmId: string): SessionRecord | null {
  try {
    return readRecord(dir, casmId);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function latestTarget(repo: string, branch: string, env: NodeJS.ProcessEnv) {
  return hasOrigin(repo, env) ? "refs/remotes/origin/" + branch : "refs/heads/" + branch;
}

export function deliveryPlan(
  dir: string,
  project: string,
  thread: string,
  env = process.env,
): DeliveryPlan {
  env = { ...env, GIT_NO_REPLACE_OBJECTS: "1" };
  const events = readEvents(dir, project);
  if (pendingDiscard(events, thread)) throw failure(4, "閉じる案を確認中です");
  const view = threadView(dir, project, thread);
  if (view.unchanged) throw failure(2, "変更なしで完了したため納品案はありません");
  const record = view.casmId ? readRecordIfPresent(dir, view.casmId) : null;
  const tree = record?.worktree;
  const cloud = record?.cloud;
  if (
    !record ||
    record.status !== "done" ||
    view.state === "done" ||
    tree?.error ||
    (!tree && !cloud?.branch)
  )
    throw failure(
      2,
      "Thread has no worktree branch or finished cloud snapshot — 納品できる作業結果がありません",
    );
  const repo = tree?.repo ?? record.cwd;
  const branch = tree?.branch ?? cloud!.branch!;
  const cloudHead = cloud?.branch
    ? (cloud.head ??
      repoGit(
        repo,
        [
          "--git-dir=" + join(dir, "cloud-git", record.casmId),
          "rev-parse",
          "--verify",
          "refs/casm/" + cloud.branch,
        ],
        env,
      ).stdout?.trim())
    : undefined;
  const head = tree?.head ?? cloudHead;
  if (
    !head ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) ||
    (tree ? !workBranches(record.casmId).includes(branch) : !branch.startsWith("claude/"))
  )
    throw failure(2, "作業ブランチの確定した head がありません");
  const ref = "refs/heads/" + branch;
  git(repo, ["check-ref-format", ref], env);
  const actual = tree ? git(repo, ["rev-parse", "--verify", ref], env) : remoteHead(repo, ref, env);
  if (actual !== head) throw failure(4, "作業ブランチの head が変わりました");
  const created = events.findLast(
    (e) => e.seq === view.createdSeq || (e.kind === "thread.base" && e.thread === thread),
  );
  const config = readConfig(dir, project);
  const base =
    typeof created?.defaultBranch === "string"
      ? created.defaultBranch
      : defaultBranch(repo, config.release ?? config.defaultBranch, env);
  const intermediate = events.findLast((e) => e.thread === thread && e.kind === "thread.target");
  const applied = events.findLast(
    (e) => e.thread === thread && e.kind === "delivery.progress" && e.stage === "integrated",
  );
  const target =
    intermediate && intermediate.seq > (applied?.seq ?? 0)
      ? String(intermediate.targetRef).slice("refs/heads/".length)
      : base;
  if (branch === base || branch === target) throw failure(2, "作業ブランチを納品先に指定できません");
  if (
    config.release &&
    (base !== config.release.integration ||
      target === config.release.verified ||
      repo !== config.repo)
  )
    throw failure(4, "ブランチの設定が変わりました。納品先を再確認してください");
  const verify = verifyConfig(config);
  if (config.release && !verify) throw failure(4, "検査済みのブランチを使うには verify が必要です");
  let proposalHead = head;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.thread !== thread) continue;
    if (breaksSync(e)) break;
    if (
      e.kind === "delivery.progress" &&
      e.mechanicalSync === true &&
      e.syncedHead === proposalHead &&
      typeof e.syncedFrom === "string"
    )
      proposalHead = e.syncedFrom;
  }
  const copy =
    record.copy?.head === head
      ? record.copy
      : publication(
          undefined,
          fallbackSubject(
            tree
              ? candidateDiff(repo, tree.base, latestTarget(repo, base, env), head, env).paths
              : [],
            proposalHead,
            "統合",
          ),
          thread,
        );
  const check = verifyOf(events, thread);
  const verification =
    check?.commit === head
      ? check.state === "passed" && copy.description
        ? ""
        : "承認案作成時の verify (" + head.slice(0, 12) + ") " + check.state
      : copy.description
        ? ""
        : "未確認（この変更の検査記録なし）";
  const plan = {
    message: {
      subject: copy.subject,
      body: copy.body,
      description:
        target === base && config.delivery?.route !== "direct" ? pullBody(copy, verification) : "",
    },
    ...(tree &&
      verify &&
      needsVerifyApproval(view, config, events) && {
        hostVerify: verify.command,
        ...(verify.screenshot && { hostScreenshot: true }),
      }),
    repo,
    ...endpoint(repo, env),
    branch,
    head,
    defaultBranch: base,
    target,
    method: "merge commit" as const,
    ...(target === base && config.delivery?.route === "direct" && { route: "direct" as const }),
    worktree: tree?.path ?? null,
    localBranch: tree ? branch : null,
    remoteBranch: branch,
    previousRemoteHead:
      tree && hasOrigin(repo, env) && target === base
        ? remoteHead(repo, ref, env)
        : tree
          ? null
          : head,
    cloudSource:
      tree && cloud?.branch && cloudHead ? { branch: cloud.branch, head: cloudHead } : null,
    intermediate: base !== target,
  };
  if (cloud && plan.remoteId !== sha(cloud.remote))
    throw failure(4, "cloud のリポジトリと origin が異なります");
  if (
    plan.cloudSource &&
    (!plan.cloudSource.branch.startsWith("claude/") ||
      plan.cloudSource.branch === base ||
      plan.cloudSource.branch === target ||
      !/^[a-f0-9]{40,64}$/.test(plan.cloudSource.head) ||
      remoteHead(repo, "refs/heads/" + plan.cloudSource.branch, env) !== plan.cloudSource.head)
  )
    throw failure(4, "クラウドブランチの head が変わりました");
  return { ...plan, id: sha(JSON.stringify([project, thread, record.casmId, plan])) };
}

// Compare the original PR text, never strip a paragraph from user-supplied prose.
function proposal(plan: DeliveryPlan, description: string) {
  const { id: _id, head: _head, previousRemoteHead: _previous, message, ...rest } = plan;
  return { ...rest, message: { ...message, description } };
}

function proposalDescription(record: SessionRecord, head: string) {
  return record.copy?.head === head ? record.copy.description : "";
}

export function inheritedPlan(
  dir: string,
  project: string,
  thread: string,
  signed: string | DeliveryPlan,
  current: DeliveryPlan,
  env = process.env,
) {
  env = { ...env, GIT_NO_REPLACE_OBJECTS: "1" };
  const events = readEvents(dir, project);
  const id = typeof signed === "string" ? signed : signed.id;
  const update = events.findLast(
    (e) =>
      e.thread === thread &&
      e.kind === "delivery.progress" &&
      e.stage === "updating" &&
      e.planId === id,
  );
  const old = update?.plan as DeliveryPlan | undefined;
  const view = threadView(dir, project, thread);
  if (!view.casmId || view.undelivered.length) return false;
  const description = proposalDescription(readRecord(dir, view.casmId), current.head);
  if (
    !update ||
    !old ||
    old.id !== id ||
    (typeof signed !== "string" && !isDeepStrictEqual(old, signed)) ||
    !current.worktree ||
    !existsSync(current.worktree) ||
    current.intermediate ||
    typeof update.proposalDescription !== "string" ||
    !isDeepStrictEqual(proposal(old, update.proposalDescription), proposal(current, description))
  )
    return false;
  let head = old.head;
  for (const e of events) {
    if (e.thread !== thread || e.seq <= update.seq) continue;
    if (breaksSync(e)) return false;
    if (e.kind === "delivery.progress" && e.mechanicalSync === true) {
      if (e.syncedFrom !== head || typeof e.syncedHead !== "string") return false;
      head = e.syncedHead;
    }
  }
  if (
    head !== current.head ||
    (!current.hostVerify && !verifiedFor(events, thread, head, readConfig(dir, project)))
  )
    return false;
  checkTree(current, env);
  if (
    repoGit(current.worktree, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], env).status !== 1
  )
    return false;
  return (
    mechanicalBaseSync(
      current.repo,
      old.head,
      head,
      latestBase(current.repo, current.target, env),
      null,
      env,
    ) && old
  );
}

export function approveDelivery(
  dir: string,
  project: string,
  thread: string,
  signed: string | DeliveryPlan,
  proof: Proof,
  env = process.env,
): Event {
  return appendEvents(dir, project, (events) => {
    if (pendingDiscard(events, thread)) throw failure(4, "閉じる案を確認中です");
    let plan: DeliveryPlan;
    let recheck = false;
    try {
      plan = deliveryPlan(dir, project, thread, env);
    } catch (error) {
      if (typeof signed === "string" || !isSshLocked(error)) throw error;
      // The server supplies the snapshot bound to the verified challenge. The
      // Hub must compare the full plan before it can perform any operation.
      plan = signed;
      recheck = true;
    }
    checkTree(plan, env);
    if (
      plan.worktree &&
      existsSync(plan.worktree) &&
      repoGit(plan.worktree, ["rev-parse", "--verify", "MERGE_HEAD"], env).status === 0
    )
      throw failure(4, "衝突解消中です");
    let signedPlan: DeliveryPlan | undefined;
    if (plan.id !== (typeof signed === "string" ? signed : signed.id)) {
      const old = inheritedPlan(dir, project, thread, signed, plan, env);
      if (!old) throw failure(4, "納品案が変わりました。改めて確認してください");
      signedPlan = old;
    }
    if (approvedDelivery(events, thread)) throw failure(4, "承認済みの納品が進行中です");
    if (verifyConfigInvalid(readConfig(dir, project))) throw failure(4, VERIFY_CONFIG_INVALID);
    if (
      plan.worktree &&
      !plan.hostVerify &&
      !verifiedFor(events, thread, plan.head, readConfig(dir, project))
    )
      throw failure(4, "この head の verify 通過を待っています");
    // The tracking ref was fetched when the plan was prepared. An unlocked retry
    // must still distinguish a fast-forward from a rewritten destination.
    const base =
      !plan.intermediate &&
      plan.remote &&
      repoGit(
        plan.repo,
        ["rev-parse", "--verify", "refs/remotes/origin/" + plan.target],
        env,
      ).stdout?.trim();
    const verify = verifyConfig(readConfig(dir, project));
    return [
      {
        ...proof,
        verifyKey: verify ? verifyKey(verify) : null,
        ...(signedPlan && { signedPlan }),
        kind: "delivery.approved",
        origin: "human",
        thread,
        plan,
        ...(base ? { base } : {}),
        ...(recheck ? { recheck } : {}),
        verdict: "adopted",
      },
    ];
  })[0]!;
}
function remoteHead(repo: string, ref: string, env: NodeJS.ProcessEnv): string | null {
  const result = git(repo, ["ls-remote", "--refs", "origin", ref], env);
  return result ? result.split("\t")[0]! : null;
}
function transportInterrupted(error: unknown): boolean {
  return (
    error instanceof Error &&
    /ETIMEDOUT|remote end hung up|unexpected disconnect|connection (?:reset|closed|timed out)|broken pipe|early EOF|network is unreachable/i.test(
      error.message,
    )
  );
}
export function pushWithLease(
  repo: string,
  ref: string,
  expected: string | null,
  next: string,
  env: NodeJS.ProcessEnv,
) {
  const lease = "--force-with-lease=" + ref + ":" + (expected ?? "");
  try {
    git(
      repo,
      ["push", "--no-follow-tags", "--recurse-submodules=no", lease, "origin", next + ":" + ref],
      env,
    );
  } catch (error) {
    // A disconnect may arrive after receive-pack updated the ref. The next
    // sweep reads the remote ref before considering another leased push.
    if (isSshLocked(error) || transportInterrupted(error)) throw error;
    if (remoteHead(repo, ref, env) === (next || null)) return;
    throw error;
  }
}
function ancestor(repo: string, head: string, into: string, env: NodeJS.ProcessEnv): boolean {
  const result = repoGit(repo, ["merge-base", "--is-ancestor", head, into], env);
  if (result.status !== 0 && result.status !== 1) throw failure(4, result.stderr);
  return result.status === 0;
}

function checkTree(plan: DeliveryPlan, env: NodeJS.ProcessEnv) {
  if (!plan.worktree || !existsSync(plan.worktree)) return;
  if (
    git(plan.worktree, ["symbolic-ref", "HEAD"], env) !== sourceRef(plan) ||
    git(plan.worktree, ["rev-parse", "HEAD"], env) !== plan.head ||
    git(plan.worktree, ["status", "--porcelain", "--untracked-files=all"], env)
  )
    throw failure(4, "worktree に承認後の変更があります");
}

type Progress = (stage: string, detail?: Record<string, unknown>, extra?: NewEvent[]) => void;
function recordProgress(
  dir: string,
  project: string,
  thread: string,
  plan: DeliveryPlan,
  history: Event[],
  approval?: Event,
): Progress {
  return (stage: string, detail: Record<string, unknown> = {}, extra: NewEvent[] = []) => {
    const last = history.findLast((e) => e.kind === "delivery.progress");
    if (
      last?.stage === stage &&
      last.planId === plan.id &&
      last.reason === detail.reason &&
      last.syncedHead === detail.syncedHead &&
      last.head === detail.head &&
      last.syncRequest === detail.syncRequest
    )
      return;
    const added = appendEvents(dir, project, (events) =>
      approval && approvedDelivery(events, thread)?.seq !== approval.seq
        ? []
        : [
            { kind: "delivery.progress", origin: "hub", thread, planId: plan.id, stage, ...detail },
            ...extra,
          ],
    );
    history.push(...added);
  };
}

function conflictFingerprint(path: string, env: NodeJS.ProcessEnv): string {
  return sha(
    git(path, ["diff", "--binary", "HEAD"], env) +
      git(path, ["status", "--porcelain", "--untracked-files=all"], env),
  );
}
function fetchCloud(plan: DeliveryPlan, branch: string, expected: string, env: NodeJS.ProcessEnv) {
  // Read the advertised branch into a dedicated ref so a concurrent fetch cannot replace FETCH_HEAD.
  const ref = "refs/remotes/origin/" + branch;
  git(plan.repo, ["fetch", "--no-tags", "origin", "+refs/heads/" + branch + ":" + ref], env);
  if (git(plan.repo, ["rev-parse", ref], env) !== expected)
    throw failure(4, "クラウドブランチの head が変わりました");
}
function updateWorktree(
  dir: string,
  thread: string,
  plan: DeliveryPlan,
  record: SessionRecord,
  env: NodeJS.ProcessEnv,
  base: string,
  history: Event[],
  progress: Progress,
  approval?: Event,
) {
  env = { ...env, GIT_NO_REPLACE_OBJECTS: "1" };
  if (record.cloud && !record.worktree) {
    record.worktree = createWorktree(dir, plan.repo, record.casmId, env, plan.head);
    saveRecord(dir, record);
  }
  if (!record.worktree || !existsSync(record.worktree.path))
    throw failure(4, "デフォルトブランチを取り込む worktree がありません");
  const path = record.worktree.path;
  const merging = repoGit(path, ["rev-parse", "--verify", "MERGE_HEAD"], env).stdout?.trim();
  // A read-only worker can still deliver an existing commit, but cannot resolve
  // a conflict. Check the same pair without touching the index or worktree.
  const readOnly = !record.cloud && !record.write;
  if (!merging) {
    checkTree(plan, env);
    if (readOnly) {
      const check = repoGit(
        path,
        ["-c", "merge.renormalize=false", "merge-tree", "--write-tree", plan.head, base],
        env,
      );
      if (check.status !== 0)
        throw failure(
          4,
          check.status === 1
            ? READ_ONLY_CONFLICT
            : "読み取り専用の作業ブランチでマージ可能性を確認できません",
        );
    }
    progress("updating", {
      base,
      plan,
      proposalDescription: proposalDescription(record, plan.head),
    });
    const merge = repoGit(
      path,
      ["-c", "merge.renormalize=false", "merge", "--no-ff", "--no-commit", "--no-autostash", base],
      env,
    );
    if (merge.status !== 0 && !git(path, ["ls-files", "-u"], env)) throw failure(4, merge.stderr);
  } else if (!history.some((e) => e.stage === "updating" && e.base === merging))
    throw failure(4, "別のマージが進行中です");
  if (git(path, ["ls-files", "-u"], env)) {
    if (readOnly) throw failure(4, "担当が読み取り専用のため、進行中の衝突を解消できません");
    if (record.cloud) {
      record.worktree.cloudConflict = conflictFingerprint(path, env);
      saveRecord(dir, record);
    }
    const message = record.cloud
      ? "クラウドの作業ブランチに origin/" +
        plan.defaultBranch +
        " を取り込み、衝突を解消してテストし、通常のターンの成果として返してください。"
      : "デフォルトブランチとの衝突を worktree に展開しました。ファイルを編集して衝突を解消し、テストして review_ready を報告してください。git add と統合コミットは hub が行います。";
    progress(
      "conflict",
      { head: plan.head, base, ...(approval && !approval.auto && { approval: approval.seq }) },
      [
        {
          kind: "message",
          thread,
          origin: "hub",
          from: "coord",
          deliveryConflict: true,
          text:
            message +
            (approval && !approval.auto
              ? " 承認時の版は " +
                plan.head +
                " です。両立しない変更は解消前に二択で本人に確認してください。"
              : ""),
        },
        {
          kind: "report",
          thread: "coord",
          origin: "hub",
          about: thread,
          state: "blocked",
          reason: message,
        },
      ],
    );
  } else {
    git(
      path,
      [
        "commit",
        "-m",
        "chore(sync): " + plan.defaultBranch + " の変更を作業枝に統合 (" + base.slice(0, 10) + ")",
        "-m",
        "intent: 納品先の変更と合わせて作業結果を検査する\n\nCasm-Thread: " + thread,
      ],
      env,
    );
    finishSync(
      dir,
      record,
      plan,
      git(path, ["rev-parse", "HEAD"], env),
      base,
      progress,
      env,
      approval,
    );
  }
}

// Record a reason once. The same reason is written again only after the thread or its
// delivery moved on (a new turn, a delivery stage or an approval).
export function deferral(events: Event[], thread: string, reason: string): NewEvent[] {
  const last = events.findLast(
    (e) =>
      e.thread === thread &&
      ["delivery.deferred", "turn.finished", "delivery.progress", "delivery.approved"].includes(
        e.kind,
      ),
  );
  return last?.kind === "delivery.deferred" && last.reason === reason
    ? []
    : [{ kind: "delivery.deferred", origin: "hub", thread, reason }];
}

// reviewHook owns the first return. A later base advance must not require a new
// worker turn just to trigger that hook again. Both automatic paths hold the worker lock.
function returnLateConflict(
  dir: string,
  project: string,
  view: ThreadView,
  record: SessionRecord,
  plan: DeliveryPlan,
  base: string,
  conflicts: string[],
  env: NodeJS.ProcessEnv,
  automatic: boolean,
) {
  const { thread } = view;
  appendEvents(dir, project, (latest) => {
    const config = readConfig(dir, project);
    const current = deriveThread(latest, thread, recordLookup(dir));
    const report = reviewReport(latest, current);
    // A moved thread, a running check or an approval decides on its own next sweep.
    if (
      !record.worktree ||
      !report ||
      current.state !== "review_ready" ||
      current.delivery?.stage !== "review" ||
      current.casmId !== view.casmId ||
      current.turns !== view.turns ||
      returned(latest, current) ||
      approvedDelivery(latest, thread) ||
      verifyOf(latest, thread)?.state === "running" ||
      deliveryPlan(dir, project, thread, env).id !== plan.id
    )
      return [];
    // These can hold for many sweeps, so say why the conflict stays unexpanded.
    const waiting = report.conflictDeferred
      ? !record.cloud && !record.write
        ? READ_ONLY_CONFLICT
        : "衝突の自動展開が上限に達したため、調整役の判断を待っています"
      : current.undelivered.length
        ? "未配達の入力があるため、届いてから衝突を展開します"
        : current.cards.some(isOpen)
          ? "確認待ちのカードがあるため、確認されてから衝突を展開します"
          : null;
    if (waiting) return deferral(latest, thread, waiting);
    if (automatic) {
      if (!autoAuthorized(config, latest)) return [];
      autoReady(current, record);
    }
    const result = returnWork(
      {
        kind: "return",
        reason: `デフォルトブランチ（${base}）との衝突: ${conflicts.join(", ").slice(0, 1500)}`,
        conflict: { branch: plan.defaultBranch, base, tree: record.worktree },
      },
      latest,
      current,
      config,
      record,
      env,
    );
    return typeof result === "string"
      ? [{ kind: "delivery.progress", origin: "hub", thread, stage: "stopped", reason: result }]
      : result;
  });
}

function finishSync(
  dir: string,
  record: SessionRecord,
  plan: DeliveryPlan,
  next: string,
  base: string,
  progress: Progress,
  env: NodeJS.ProcessEnv,
  approval?: Event,
) {
  env = { ...env, GIT_NO_REPLACE_OBJECTS: "1" };
  const original = approval?.plan as DeliveryPlan | undefined;
  const mechanicalSync =
    !!plan.localBranch &&
    mechanicalBaseSync(
      plan.repo,
      original?.head ?? plan.head,
      next,
      base,
      typeof approval?.base === "string" ? approval.base : null,
      env,
    );
  record.worktree!.head = next;
  if (record.copy?.head === plan.head) record.copy.head = next;
  saveRecord(dir, record);
  checkTree({ ...plan, head: next }, env);
  if (
    repoGit(record.worktree!.path, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], env)
      .status !== 1
  )
    throw failure(4, "衝突解消中です");
  progress(approval && mechanicalSync ? "checks" : "review", {
    syncedFrom: plan.head,
    syncedHead: next,
    base,
    mechanicalSync,
    ...(approval &&
      !mechanicalSync && { invalidated: true, reason: "統合結果が承認した変更と異なります" }),
  });
}

// A reviewed head with no stop reason is what the person sees in the approval item.
// A stop after approval (conflict, failed integration check) carries a reason and
// lets the next preview integrate the default branch again.
export function awaitingApproval(view: ThreadView, plan: DeliveryPlan) {
  const delivery = view.delivery;
  return (
    !!plan.localBranch &&
    delivery?.stage === "review" &&
    !delivery.reason &&
    delivery.review?.head === plan.head
  );
}

const overlappingFiles = "納品先と変更ファイルが重なっています";

// Refresh the candidate before showing it for a new approval.
export function prepareDelivery(
  dir: string,
  project: string,
  thread: string,
  env = process.env,
  speculative = false,
): DeliveryPlan {
  const view = threadView(dir, project, thread);
  if (!view.handle || !view.casmId) throw failure(2, "Thread has no worker");
  const release = acquireLock(dir, view.handle, true);
  try {
    const history = readEvents(dir, project).filter((e) => e.thread === thread);
    const prepared = (plan: DeliveryPlan) => {
      if (preparationWait(history, thread))
        append(dir, project, {
          kind: "delivery.prepare",
          origin: "hub",
          thread,
          waiting: false,
        });
      return plan;
    };
    if (verifyOf(readEvents(dir, project), thread)?.state === "running")
      throw waitFailure("verify を実行中です", "verifying");
    if (approvedDelivery(history, thread))
      throw waitFailure("承認済みの納品が進行中です", "delivering");
    let plan = deliveryPlan(dir, project, thread, env);
    const record = readRecord(dir, view.casmId);
    if (plan.intermediate) return prepared(plan);
    // Check for conflicts even while the reviewed head is waiting for approval.
    // Only a clean integration is deferred until after approval.
    const checkedBase =
      speculative && record.worktree && !record.cloud
        ? latestBase(plan.repo, plan.defaultBranch, env)
        : undefined;
    if (checkedBase) {
      const fork = git(plan.repo, ["merge-base", checkedBase, plan.head], env);
      const conflicts = mergeConflicts(plan.repo, fork, checkedBase, plan.head, env);
      if (conflicts) {
        returnLateConflict(dir, project, view, record, plan, checkedBase, conflicts, env, false);
        throw new DeliveryDeferred("衝突の確認を待っています");
      }
    }
    if (record.cloud && !record.worktree) fetchCloud(plan, plan.branch, plan.head, env);
    if (record.worktree && plan.cloudSource && record.worktree.base !== plan.cloudSource.head) {
      const tree = record.worktree;
      fetchCloud(plan, plan.cloudSource.branch, plan.cloudSource.head, env);
      if (tree.cloudConflict) {
        if (conflictFingerprint(tree.path, env) !== tree.cloudConflict)
          throw failure(4, "衝突を展開した worktree に変更があります");
        git(tree.path, ["merge", "--abort"], env);
        delete tree.cloudConflict;
        saveRecord(dir, record);
      }
      checkTree(plan, env);
      git(tree.path, ["merge", "--ff-only", plan.cloudSource.head], env);
      tree.head = tree.base = plan.cloudSource.head;
      saveRecord(dir, record);
      plan = deliveryPlan(dir, project, thread, env);
    }
    // The person approves the head the coordinator reviewed. Integrating the default
    // branch waits until after approval (manualMergeReady) so the item is not withdrawn.
    let current = threadView(dir, project, thread);
    if (awaitingApproval(current, plan)) return prepared(plan);
    checkTree(plan, env);
    const base = checkedBase ?? latestBase(plan.repo, plan.defaultBranch, env);
    // The coordinator may have reviewed this head while Git was fetching.
    if (checkedBase === undefined) {
      current = threadView(dir, project, thread);
      if (awaitingApproval(current, plan)) return prepared(plan);
    }
    // A hold protects the snapshot even before the coordinator records a review.
    // Fetch for the approval anchor, but leave integration to manualMergeReady.
    if (current.deliveryHold) {
      if (speculative) return prepared(plan);
      // An SSH wait masks the stop reason in the view. A new worker turn or
      // target supersedes the stop, so never apply it to a later candidate.
      const last = history.findLast((e) => e.kind === "delivery.progress" || breaksSync(e));
      const overlap =
        last?.kind === "delivery.progress" &&
        last.stage === "review" &&
        last.invalidated === true &&
        last.reason === overlappingFiles;
      // An overlap rejected after approval needs a new integrated proposal.
      // Other returns can only reopen an actual conflict.
      if (!overlap) {
        if (!current.delivery?.reason) return prepared(plan);
        const fork = git(plan.repo, ["merge-base", base, plan.head], env);
        if (!mergeConflicts(plan.repo, fork, base, plan.head, env)) return prepared(plan);
      }
    }
    if (ancestor(plan.repo, plan.head, base, env) || ancestor(plan.repo, base, plan.head, env))
      return prepared(plan);
    if (
      readConfig(dir, project).release &&
      record.worktree &&
      canMechanicalSync(plan.repo, plan.head, base, record.worktree.base, env)
    )
      return prepared(plan);
    updateWorktree(
      dir,
      thread,
      plan,
      record,
      env,
      base,
      history,
      recordProgress(dir, project, thread, plan, history),
    );
    if (record.worktree?.head === plan.head) throw waitFailure("衝突解消中です", "resolving");
    return prepared(deliveryPlan(dir, project, thread, env));
  } catch (error) {
    if (isSshLocked(error))
      appendEvents(dir, project, (events) => {
        if (
          preparationWait(events, thread) ||
          approvedDelivery(events, thread) ||
          events.some((e) => e.thread === thread && e.kind === "thread.closed")
        )
          return [];
        return [
          {
            kind: "delivery.prepare",
            origin: "hub",
            thread,
            waiting: true,
            reason: (error as Error).message,
          },
        ];
      });
    throw error;
  } finally {
    release();
  }
}
function cleanDelivery(
  dir: string,
  plan: DeliveryPlan,
  record: SessionRecord,
  progress: Progress,
  env: NodeJS.ProcessEnv,
  pushRef = pushWithLease,
) {
  const { repo, head } = plan;
  const ref = sourceRef(plan);
  if (endpoint(repo, env).remoteId !== plan.remoteId)
    throw failure(4, "origin が承認後に変わりました");
  const remote = remoteHead(repo, ref, env);
  const prior =
    plan.route === "direct" &&
    remote &&
    remote === plan.previousRemoteHead &&
    ancestor(repo, remote, head, env);
  if (remote && remote !== head && !prior)
    throw failure(4, "リモートブランチに別の変更があり削除を保留しました");
  const cloudRef = plan.cloudSource ? "refs/heads/" + plan.cloudSource.branch : null;
  const cloudHead = cloudRef ? remoteHead(repo, cloudRef, env) : null;
  if (cloudHead && cloudHead !== plan.cloudSource?.head)
    throw failure(4, "クラウドブランチに別の変更があり削除を保留しました");
  if (plan.localBranch) {
    const list = git(repo, ["for-each-ref", "--format=%(refname) %(objectname)", ref], env);
    if (list && list !== ref + " " + head)
      throw failure(4, "ローカルブランチに別の変更があり削除を保留しました");
    checkTree(plan, env);
    const registration = git(repo, ["worktree", "list", "--porcelain", "-z"], env)
      .split("\0\0")
      .map((entry) => entry.split("\0"))
      .find((fields) => fields[0] === "worktree " + plan.worktree);
    if (
      registration &&
      (!registration.includes("branch " + ref) || !registration.includes("HEAD " + head))
    )
      throw failure(4, "worktree の登録が変わりました");
    if (plan.worktree && registration) {
      git(repo, ["worktree", "remove", plan.worktree], env);
      progress("worktreeRemoved", { path: plan.worktree });
    }
    if (list) {
      if (
        git(repo, ["worktree", "list", "--porcelain"], env)
          .split("\n")
          .includes("branch " + ref)
      )
        throw failure(4, "別の worktree が作業ブランチを使用しています");
      git(repo, ["update-ref", "-d", ref, head], env);
      progress("localRemoved", { ref, head });
    }
    if (record.worktree) {
      record.worktree.removed = true;
      saveRecord(dir, record);
    }
  }
  if (remote) pushRef(repo, ref, remote, "", env);
  if (cloudHead && cloudRef) pushRef(repo, cloudRef, cloudHead, "", env);
  if (
    remoteHead(repo, ref, env) ||
    (cloudRef && remoteHead(repo, cloudRef, env)) ||
    (plan.localBranch &&
      repoGit(repo, ["show-ref", "--verify", "--quiet", ref], env).status !== 1) ||
    (plan.worktree && existsSync(plan.worktree))
  )
    throw failure(4, "作業ブランチまたは worktree が残っています");
  progress("remoteRemoved", { ref, head, cloud: plan.cloudSource });
}
function manualMergeReady(
  dir: string,
  project: string,
  thread: string,
  approval: Event,
  plan: DeliveryPlan,
  base: string,
  progress: Progress,
  env: NodeJS.ProcessEnv,
  checkedHead = plan.head,
): string | false {
  const review = (reason: string): false => {
    progress("review", { reason, invalidated: true });
    return false;
  };
  const current = readEvents(dir, project);
  if (approvedDelivery(current, thread)?.seq !== approval.seq) return false;
  if (pendingDeliveryInput(deriveThread(current, thread, recordLookup(dir)), approval))
    return review(pendingInputReason);
  const { repo, head } = plan;
  if (typeof approval.base === "string" && !ancestor(repo, approval.base, base, env))
    return review("承認時の納品先からの前進を確認できません");
  if (ancestor(repo, base, head, env)) {
    const config = readConfig(dir, project);
    if (
      plan.worktree &&
      config.verify &&
      !verifiedFor(readEvents(dir, project), thread, checkedHead, config)
    )
      return review("承認した作業ブランチの verify を再確認してください");
    return git(repo, ["rev-parse", head + "^{tree}"], env);
  }
  if (!approval.base) return review("承認時の納品先を確認できません");
  const merge = repoGit(
    repo,
    ["-c", "merge.renormalize=false", "merge-tree", "--write-tree", base, head],
    env,
  );
  if (merge.status === 1) {
    if (!approval.auto && plan.localBranch && typeof approval.base === "string") {
      const view = threadView(dir, project, thread);
      if (view.casmId) {
        const record = readRecord(dir, view.casmId);
        const history = current.filter((e) => e.thread === thread && e.seq > approval.seq);
        updateWorktree(dir, thread, plan, record, env, base, history, progress, approval);
        return false;
      }
    }
    return review("納品先との統合で衝突しました");
  }
  if (merge.status !== 0) throw failure(4, merge.stderr || "統合結果を確認できません");
  // The approved head goes in unchanged. A clean merge that touches the same files
  // as the default branch is guarded by the integration check, not by a new approval.
  // Without a configured check, keep requiring disjoint files.
  const mechanical = canMechanicalSync(
    repo,
    head,
    base,
    String(approval.base),
    env,
    merge.stdout.trim(),
  );
  const config = readConfig(dir, project);
  if (!mechanical && config.verify === undefined) return review(overlappingFiles);
  if (
    mechanical &&
    config.release &&
    config.verify &&
    verifiedFor(current, thread, checkedHead, config)
  )
    return merge.stdout.trim();
  const result = integrationVerify(
    dir,
    project,
    thread,
    approval,
    plan,
    base,
    merge.stdout.trim(),
    env,
  );
  if (result === "running" || result === "waiting") {
    progress("checks", {
      reason: result === "waiting" ? HOST_CHECK_WAIT : "納品先との統合結果を verify 中です",
    });
    return false;
  }
  return result === "passed" ? merge.stdout.trim() : review(result);
}

// This receipt authorizes cleanup only. Never resume it through the publication path.
function finishContentDelivery(
  dir: string,
  project: string,
  thread: string,
  approval: Event,
  record: SessionRecord,
  env: NodeJS.ProcessEnv,
) {
  const plan = approval.plan as DeliveryPlan;
  const { repo, head, branch } = plan;
  const into = "refs/heads/" + plan.target;
  const tip = latestBase(repo, plan.target, env);
  // Keep the final eligibility check, cleanup and close together under the ledger lock.
  appendEvents(dir, project, (events) => {
    const config = readConfig(dir, project);
    const view = deriveThread(events, thread, recordLookup(dir));
    autoReady(view, record);
    if (
      approvedDelivery(events, thread)?.seq !== approval.seq ||
      !autoAuthorized(config, events) ||
      (config.policyRevision ?? 0) !== approval.policyRevision ||
      config.archivedAt ||
      !verifiedFor(events, thread, head, config) ||
      verifyOf(events, thread)?.state === "running" ||
      view.casmId !== record.casmId ||
      record.worktree?.head !== head ||
      record.worktree.error ||
      record.worktree.repo !== repo ||
      record.worktree.path !== plan.worktree ||
      record.worktree.branch !== branch ||
      (plan.previousRemoteHead && plan.previousRemoteHead !== head) ||
      record.cloud ||
      events.some(
        (e) =>
          e.thread === thread &&
          e.seq > approval.seq &&
          ["thread.target", "thread.base", "turn.finished"].includes(e.kind),
      )
    )
      throw failure(4, "実質取り込みの確認条件が変わりました");
    if (
      existsSync(record.worktree.path) &&
      repoGit(record.worktree.path, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], env)
        .status !== 1
    )
      throw failure(4, "衝突解消中です");
    const proof = contentMerged(dir, project, thread, events, plan, tip, env);
    if (
      !proof ||
      !isDeepStrictEqual(proof, approval.contentMerged) ||
      remoteHead(repo, into, env) !== tip
    )
      throw failure(4, "取り込み先で作業内容の一致を再確認できません");
    cleanDelivery(dir, plan, record, () => {}, env);
    return [
      {
        kind: "thread.closed",
        origin: "hub",
        thread,
        auto: true,
        head,
        planId: plan.id,
        approval: approval.seq,
        verdict: "adopted",
        cleaned: true,
        pushed: true,
        merged: { branch, into, commit: tip, contentMerged: true, ...proof },
      },
    ];
  });
}

// A signed resolution may supersede the hub's earlier conflict prompt.
function pendingDeliveryInput(view: ThreadView, approval: Event) {
  return view.undelivered.some(
    (e) => approval.auto || e.seq > approval.seq || e.deliveryConflict !== true,
  );
}

class DeliveryDeferred extends Error {}

// One sweep holds the worker's resume lock. Replay uses remote refs and the PR as receipts
// for operations that completed immediately before a hub crash.
function advance(
  dir: string,
  project: string,
  thread: string,
  approval: Event,
  record: SessionRecord,
  env: NodeJS.ProcessEnv,
) {
  env = { ...env, GIT_NO_REPLACE_OBJECTS: "1" };
  const original = approval.plan as DeliveryPlan;
  let plan = original;
  const { repo, branch } = original;
  let head = original.head;
  const ref = sourceRef(plan);
  const history = readEvents(dir, project).filter(
    (e) => e.thread === thread && e.seq > approval.seq,
  );
  const progress = recordProgress(dir, project, thread, plan, history, approval);
  let mergeCommit = history.find((e) => e.stage === "merged")?.commit as string | undefined;
  let cleaning = !!mergeCommit;
  const changed = (events: Event[]) => {
    const config = readConfig(dir, project);
    const verify = verifyConfig(config);
    return (
      events.some(
        (e) =>
          e.thread === thread &&
          e.seq > approval.seq &&
          (breaksSync(e) || (e.kind === "delivery.hold" && e.hold === true)),
      ) ||
      !!(
        config.release &&
        (!verify ||
          plan.defaultBranch !== config.release.integration ||
          plan.target === config.release.verified ||
          repo !== config.repo)
      ) ||
      (approval.verifyKey !== undefined &&
        approval.verifyKey !== (verify ? verifyKey(verify) : null))
    );
  };
  const invalidate = (reason: string) => progress("review", { reason, invalidated: true });
  try {
    const latest = readEvents(dir, project);
    if (approvedDelivery(latest, thread)?.seq !== approval.seq) return;
    if (
      !cleaning &&
      pendingDeliveryInput(deriveThread(latest, thread, recordLookup(dir)), approval)
    ) {
      invalidate(pendingInputReason);
      return;
    }
    if (!cleaning && changed(latest)) {
      invalidate("承認後に依頼、納品先、納品前確認または検査設定が変わりました");
      return;
    }
    if (endpoint(repo, env).remoteId !== plan.remoteId)
      throw failure(4, "origin が承認後に変わりました");
    if (approval.contentMerged) {
      finishContentDelivery(dir, project, thread, approval, record, env);
      return;
    }
    if (
      !cleaning &&
      ((plan.cloudSource &&
        remoteHead(repo, "refs/heads/" + plan.cloudSource.branch, env) !== plan.cloudSource.head) ||
        (!plan.localBranch && remoteHead(repo, ref, env) !== head))
    ) {
      progress("review", { reason: "クラウドブランチの head が承認後に変わりました", invalidated: true });
      return;
    }
    const merged = history.findLast((e) => e.stage === "merged");
    if (cleaning && typeof merged?.head === "string") {
      head = merged.head;
      plan = { ...original, head };
    } else if (!cleaning && plan.localBranch) {
      const current = git(repo, ["rev-parse", ref], env);
      const lastSync = history.findLast(
        (e) => e.kind === "delivery.progress" && e.origin === "hub" && e.mechanicalSync === true,
      );
      const prior = typeof lastSync?.syncedHead === "string" ? lastSync.syncedHead : original.head;
      if (current !== original.head || prior !== original.head) {
        const tip = latestBase(repo, plan.target, env);
        // A completed remote merge may have lost its receipt. Once the source is
        // reachable, use the recorded second parent for the original diff.
        const anchor =
          current === prior &&
          typeof lastSync?.base === "string" &&
          ancestor(repo, current, tip, env)
            ? lastSync.base
            : tip;
        if (
          approval.auto ||
          plan.intermediate ||
          !record.worktree ||
          !existsSync(record.worktree.path) ||
          !ancestor(repo, prior, current, env) ||
          !mechanicalBaseSync(
            repo,
            original.head,
            current,
            anchor,
            typeof approval.base === "string" ? approval.base : null,
            env,
          )
        ) {
          invalidate("作業ブランチの head が承認後に変わりました");
          return;
        }
        if (current !== prior) {
          finishSync(
            dir,
            record,
            { ...original, head: prior },
            current,
            git(repo, ["rev-parse", current + "^2"], env),
            progress,
            env,
            approval,
          );
          return;
        }
        head = current;
        plan = { ...original, head };
        checkTree(plan, env);
      }
    }
    if (approval.recheck && !history.some((e) => e.kind === "delivery.rechecked")) {
      if (deliveryPlan(dir, project, thread, env).id !== plan.id) {
        progress("review", { reason: "納品案が署名後に変わりました", invalidated: true });
        return;
      }
      append(dir, project, { kind: "delivery.rechecked", origin: "hub", thread, planId: plan.id });
    }
    // A PR may require updating its branch. The ancestry and exact merge tree
    // were checked above by mechanicalBaseSync against the signed head.
    const settings = readConfig(dir, project);
    const inherited =
      !cleaning &&
      head !== original.head &&
      settings.release &&
      settings.verify &&
      verifiedFor(readEvents(dir, project), thread, original.head, settings);
    if (!cleaning && !inherited && (plan.hostVerify || head !== original.head)) {
      const result = approvedHeadVerify(dir, project, thread, approval, plan, env);
      if (result === "running" || result === "waiting") {
        progress("checks", {
          reason: result === "waiting" ? HOST_CHECK_WAIT : "承認した作業ブランチをホストで検査中です",
        });
        return;
      }
      if (result !== "passed") {
        progress("review", { reason: result, invalidated: true });
        return;
      }
    }
    const message = plan.message ?? publication(undefined, fallbackSubject([], head), thread);
    if (!plan.message && !cleaning) {
      progress("review", {
        reason: "題と概要を含む納品案を改めて確認してください",
        invalidated: true,
      });
      return;
    }
    if (plan.intermediate) {
      if (!plan.localBranch) throw failure(4, "中間統合にはローカルブランチが必要です");
      checkTree(plan, env);
      const targetRef = "refs/heads/" + plan.target;
      const commit = integrate(repo, targetRef, head, message.subject + "\n\n" + message.body, env);
      progress("integrated", { targetRef, commit });
      return;
    }
    let base = latestBase(repo, plan.defaultBranch, env);
    if (
      !plan.localBranch &&
      !cleaning &&
      repoGit(repo, ["cat-file", "-e", head + "^{commit}"], env).status !== 0
    ) {
      fetchCloud(plan, branch, head, env);
    }
    let reached = ancestor(repo, head, base, env);
    let verifiedTree: string | false = false;
    const checkMerge = (currentBase: string) => {
      if (currentBase !== base) return false;
      verifiedTree = manualMergeReady(
        dir,
        project,
        thread,
        approval,
        plan,
        base,
        progress,
        env,
        inherited ? original.head : head,
      );
      return !!verifiedTree;
    };
    const canMerge = (currentBase: string) => {
      if (changed(readEvents(dir, project))) {
        invalidate("納品の承認条件が変わりました");
        return false;
      }
      if (!approval.auto) return checkMerge(currentBase);
      const config = readConfig(dir, project);
      const current = readEvents(dir, project);
      if (
        !autoAuthorized(config, current) ||
        (config.delivery?.route ?? "pr") !== (plan.route ?? "pr")
      )
        throw failure(4, "自動取り込みの設定承認が必要です");
      autoReady(deriveThread(current, thread, recordLookup(dir)), record);
      if (approvedDelivery(current, thread)?.seq !== approval.seq) return false;
      if (!verifiedFor(current, thread, head, config)) {
        progress("review", { reason: "verify の再確認が必要です" });
        return false;
      }
      if (config.release && !ancestor(repo, currentBase, head, env)) return checkMerge(currentBase);
      if (currentBase === approval.base) return true;
      progress("review", { reason: "取り込み先が前進したため、案件を再検査します" });
      return false;
    };
    // Serialize the final check with hold requests. A remote merge can complete
    // even if the hub loses its connection before recording the receipt.
    const beginPublication = () => {
      // Both CLI and Web carry signedPlan when the approved preview predates a sync.
      if (
        !approval.auto &&
        !approval.signedPlan &&
        head === original.head &&
        base === approval.base
      )
        return true;
      return (
        appendEvents(dir, project, (events) => {
          if (approvedDelivery(events, thread)?.seq !== approval.seq) return [];
          const view = deriveThread(events, thread, recordLookup(dir));
          if (approval.auto) autoReady(view, record);
          else if (changed(events) || pendingDeliveryInput(view, approval))
            throw new DeliveryDeferred("納品の承認条件が変わりました");
          return [{ kind: "delivery.publishing", origin: "hub", thread, approval: approval.seq }];
        }).length > 0
      );
    };
    const pushRef: typeof pushWithLease = (...args) => {
      // Recheck the receipt after creating the merge commit, before publishing it.
      const [, destination] = args;
      if (
        plan.route === "direct" &&
        destination === "refs/heads/" + plan.target &&
        (!canMerge(base) || !beginPublication())
      )
        throw new DeliveryDeferred();
      const now = readEvents(dir, project);
      if (approvedDelivery(now, thread)?.seq !== approval.seq) throw new DeliveryDeferred();
      if (
        !cleaning &&
        (changed(now) ||
          pendingDeliveryInput(deriveThread(now, thread, recordLookup(dir)), approval))
      ) {
        invalidate("納品の承認条件が変わりました");
        throw new DeliveryDeferred();
      }
      pushWithLease(...args);
    };
    if (!cleaning && !reached) {
      if ((readConfig(dir, project).delivery?.route ?? "pr") !== (plan.route ?? "pr")) {
        progress("review", { reason: "納品方法が承認後に変わりました", invalidated: true });
        return;
      }
      // Finish an update already started by an older hub before considering its approval.
      const pending = history.findLast((e) => e.kind === "delivery.progress");
      if (pending?.stage === "updating") {
        updateWorktree(
          dir,
          thread,
          plan,
          record,
          env,
          String(pending.base),
          history,
          progress,
          approval,
        );
        return;
      }
      // Inspect an existing PR for BEHIND first. beforeMerge still checks the
      // integration tree immediately before a merge is submitted.
      const alreadyPublished = history.some((e) => e.stage === "pushed" && e.head === head);
      if ((plan.route === "direct" || !alreadyPublished || approval.auto) && !canMerge(base))
        return;
      if (approval.auto && !verifiedTree && !ancestor(repo, base, head, env)) {
        updateWorktree(dir, thread, plan, record, env, base, history, progress);
        return;
      }
    }
    if (!plan.remote) throw failure(4, "origin が未設定のため納品できません");
    if (!cleaning && plan.route === "direct") {
      if (!reached) {
        // Never move the user's checkout. Publish only a child of the exact verified base.
        const remote = remoteHead(repo, ref, env);
        if (remote !== plan.previousRemoteHead || (remote && !ancestor(repo, remote, head, env)))
          throw failure(4, "リモートブランチに別の変更があります");
        const tree = verifiedTree || git(repo, ["rev-parse", head + "^{tree}"], env);
        mergeCommit = createMerge(
          repo,
          base,
          head,
          tree,
          message.subject + "\n\n" + message.body,
          env,
        );
        checkTree(plan, env);
        if (plan.localBranch && git(repo, ["rev-parse", ref], env) !== head)
          throw failure(4, "作業ブランチの head が承認後に変わりました");
        if (
          readConfig(dir, project).delivery?.route !== "direct" ||
          endpoint(repo, env).remoteId !== plan.remoteId
        )
          throw failure(4, "納品先または納品方法が承認後に変わりました");
        pushRef(repo, "refs/heads/" + plan.target, base, mergeCommit, env);
        base = latestBase(repo, plan.target, env);
        reached = ancestor(repo, mergeCommit, base, env) && ancestor(repo, head, base, env);
        if (!reached) throw failure(4, "直接 push の到達を確認できません");
      }
      mergeCommit ??= base;
      progress("merged", {
        commit: mergeCommit,
        head,
        ...(settings.release && { into: plan.target, remoteId: plan.remoteId }),
      });
      cleaning = true;
    }
    if (!cleaning) {
      checkTree(plan, env);
      const pushed = history.some((e) => e.stage === "pushed" && e.head === head);
      if (!pushed) {
        const remote = remoteHead(repo, ref, env);
        if (remote !== head) {
          if (
            (remote !== plan.previousRemoteHead &&
              remote !== history.findLast((e) => e.stage === "pushed")?.head) ||
            (remote && (!plan.localBranch || !ancestor(repo, remote, head, env)))
          )
            throw failure(4, "リモートブランチに別の変更があります");
          pushRef(repo, ref, remote, head, env);
        }
        progress("pushed", { head });
      }
      if (!reached) {
        if (remoteHead(repo, ref, env) !== head) {
          progress("review", { reason: "PR の作業ブランチが承認後に変わりました", invalidated: true });
          return;
        }
        const previous = history.findLast((e) => typeof e.pr === "number")?.pr as
          | number
          | undefined;
        const lastPush = history.findLast((e) => e.stage === "pushed")?.seq ?? 0;
        if (
          !mergePullRequest(
            plan,
            message,
            previous,
            history.some((e) => e.stage === "merging" && e.seq > lastPush),
            progress,
            env,
            () => {
              if (plan.localBranch && git(repo, ["rev-parse", ref], env) !== head) {
                progress("review", {
                  reason: "作業ブランチの head が承認後に変わりました",
                  invalidated: true,
                });
                return false;
              }
              checkTree(plan, env);
              const currentBase = latestBase(repo, plan.target, env);
              return canMerge(currentBase) && beginPublication();
            },
            approval.auto ? "checks" : "review",
            () => {
              if (approval.auto || !plan.localBranch || ancestor(repo, base, head, env))
                return false;
              const minimum = typeof approval.base === "string" ? approval.base : null;
              const now = readEvents(dir, project);
              if (
                !minimum ||
                !ancestor(repo, minimum, base, env) ||
                changed(now) ||
                pendingDeliveryInput(deriveThread(now, thread, recordLookup(dir)), approval)
              ) {
                invalidate("納品先または承認条件が変わりました");
              } else if (
                canMechanicalSync(repo, head, base, minimum, env) ||
                repoGit(repo, ["merge-tree", "--write-tree", head, base], env).status === 1
              ) {
                updateWorktree(dir, thread, plan, record, env, base, history, progress, approval);
              } else invalidate(overlappingFiles);
              return true;
            },
          )
        )
          return;
        base = latestBase(repo, plan.target, env);
        reached = ancestor(repo, head, base, env);
      }
      const pr = history.findLast((e) => typeof e.pr === "number")?.pr as number | undefined;
      const receipt = pr ? pullMergeCommit(plan, pr, env) : null;
      if (!reached) {
        // A merge queue or delayed fetch can leave an accepted merge in flight. A merged
        // receipt already on base without the signed head is an incompatible merge strategy.
        if (receipt && ancestor(repo, receipt, base, env))
          throw failure(4, "PR 統合後のデフォルトブランチに承認済み head がありません");
        progress("merging", { pr });
        return;
      }
      mergeCommit =
        receipt && ancestor(repo, head, receipt, env) && ancestor(repo, receipt, base, env)
          ? receipt
          : base;
      progress("merged", {
        commit: mergeCommit,
        head,
        ...(settings.release && { into: plan.target, remoteId: plan.remoteId }),
      });
      cleaning = true;
    }
    if (!reached) throw failure(4, "デフォルトブランチに採用した head がありません");
    if (approvedDelivery(readEvents(dir, project), thread)?.seq !== approval.seq) return;
    cleanDelivery(dir, plan, record, progress, env, pushRef);
    append(dir, project, {
      kind: "thread.closed",
      origin: "hub",
      thread,
      planId: plan.id,
      verdict: "adopted",
      pushed: true,
      cleaned: true,
      merged: { branch, into: "refs/heads/" + plan.target, commit: mergeCommit },
      approval: approval.seq,
    });
  } catch (error) {
    if (error instanceof DeliveryDeferred) {
      if (error.message) invalidate(error.message);
      return;
    }
    if (transportInterrupted(error)) return;
    if (isSshLocked(error)) throw error;
    const partial = approval.contentMerged && plan.worktree && !existsSync(plan.worktree);
    progress(cleaning || partial ? "cleanup" : "stopped", { reason: (error as Error).message });
  }
}

// A person can finish delivery outside casm. Only record that observation when both
// namespaces and the registered worktree confirm cleanup and the published tip contains head.
export function observedDelivery(
  record: SessionRecord | null,
  fallback: string | { integration: string } | undefined,
  env: NodeJS.ProcessEnv,
  ssh?: SshGate,
): NewEvent | null {
  const tree = record?.worktree;
  if (!record?.project || record.status !== "done" || !tree || tree.error || existsSync(tree.path))
    return null;
  try {
    const ref = "refs/heads/" + tree.branch;
    if (
      repoGit(tree.repo, ["show-ref", "--verify", "--quiet", ref], env).status !== 1 ||
      !hasOrigin(tree.repo, env)
    )
      return null;
    if (
      git(tree.repo, ["worktree", "list", "--porcelain"], env)
        .split("\n")
        .includes("branch " + ref)
    )
      return null;
    const branch = defaultBranch(tree.repo, fallback, env);
    const tip = latestBase(tree.repo, branch, env);
    if (!ancestor(tree.repo, tree.head, tip, env) || remoteHead(tree.repo, ref, env)) return null;
    if (record.cloud?.branch && remoteHead(tree.repo, "refs/heads/" + record.cloud.branch, env))
      return null;
    return {
      kind: "thread.closed",
      origin: "hub",
      thread: record.project.thread,
      auto: true,
      verdict: "adopted",
      cleaned: true,
      pushed: true,
      merged: { branch: tree.branch, into: "refs/heads/" + branch, commit: tip },
      head: tree.head,
    };
  } catch (error) {
    if (isSshLocked(error)) ssh?.wait(record.project.thread, error);
    return null;
  }
}

// Adopted work whose head already reached the default branch only leaves refs behind. They
// point at published commits, so removing them loses nothing; a ref or worktree that moved
// past the default branch, or a worktree with changes, is kept and named as the reason.
function cleanAdopted(
  repo: string,
  branch: string,
  tip: string,
  tree: SessionRecord["worktree"],
  env: NodeJS.ProcessEnv,
): string {
  const ref = "refs/heads/" + branch;
  const published = (commit: string) =>
    repoGit(repo, ["cat-file", "-e", commit + "^{commit}"], env).status === 0 &&
    ancestor(repo, commit, tip, env);
  if (tree && existsSync(tree.path)) {
    const registered = git(repo, ["worktree", "list", "--porcelain"], env)
      .split("\n")
      .includes("worktree " + tree.path);
    if (!registered) return "登録の無い worktree が残っています";
    if (git(tree.path, ["status", "--porcelain", "--untracked-files=all"], env))
      return "worktree に未コミットの変更があります";
    if (!published(git(tree.path, ["rev-parse", "HEAD"], env)))
      return "worktree にデフォルトブランチに無いコミットがあります";
    git(repo, ["worktree", "remove", tree.path], env);
  }
  const local = git(repo, ["for-each-ref", "--format=%(objectname)", ref], env);
  if (local) {
    if (!published(local)) return "ローカルブランチにデフォルトブランチに無いコミットがあります";
    if (
      git(repo, ["worktree", "list", "--porcelain"], env)
        .split("\n")
        .includes("branch " + ref)
    )
      return "別の worktree が作業ブランチを使用しています";
    git(repo, ["update-ref", "-d", ref, local], env);
  }
  const remote = remoteHead(repo, ref, env);
  if (remote) {
    if (!published(remote)) return "リモートブランチにデフォルトブランチに無いコミットがあります";
    pushWithLease(repo, ref, remote, "", env);
  }
  return "";
}

// Old adopted closes did not record push or cleanup receipts. Observe their refs on the
// host, without modifying any worktree. The window can then render the observation offline.
const auditedAt = new Map<string, number>();
function auditAdoption(
  dir: string,
  project: string,
  view: ThreadView,
  env: NodeJS.ProcessEnv,
  events: Event[],
) {
  if (!view.casmId) return;
  const key = dir + "/" + project + "/" + view.thread;
  if ((auditedAt.get(key) ?? 0) + 300_000 > Date.now()) return;
  auditedAt.set(key, Date.now());
  let reason = "";
  try {
    const record = readRecord(dir, view.casmId);
    const tree = record.worktree;
    const branch = tree?.branch ?? record.cloud?.branch;
    const head = tree?.head ?? record.cloud?.head;
    const repo = tree?.repo ?? record.cwd;
    if (!branch || !head) throw failure(4, "採用時の作業ブランチまたは head が不明です");
    const config = readConfig(dir, project);
    const base = defaultBranch(repo, config.release ?? config.defaultBranch, env);
    const tip = latestBase(repo, base, env);
    if (!ancestor(repo, head, tip, env)) reason = base + " に採用した head がありません";
    else if (!hasOrigin(repo, env)) reason = "origin への push を確認できません";
    else {
      reason = cleanAdopted(repo, branch, tip, tree, env);
      if (!reason && tree && !tree.removed) {
        tree.removed = true;
        saveRecord(dir, record);
      }
    }
  } catch (error) {
    if (isSshLocked(error)) {
      auditedAt.delete(key);
      throw error;
    }
    reason = (error as Error).message;
  }
  const last = events.findLast((e) => e.thread === view.thread && e.kind === "delivery.audit");
  if (!last || last.reason !== reason)
    append(dir, project, {
      kind: "delivery.audit",
      origin: "hub",
      thread: view.thread,
      reason,
      complete: !reason,
    });
}

function autoReady(view: ThreadView, record: SessionRecord) {
  const block = automaticBlock(view);
  if (block) {
    if (view.undelivered.length || view.cards.some(isOpen)) throw new DeliveryDeferred(block);
    throw failure(4, block);
  }
  if (
    view.state !== "review_ready" ||
    record.status !== "done" ||
    record.turns.at(-1)?.status !== "done"
  )
    throw new DeliveryDeferred("スレッドの作業完了を待っています");
}

function recordGate(dir: string, project: string, thread: string, reason: string) {
  appendEvents(dir, project, (events) => {
    const last = deliveryGate(events, thread);
    return last?.kind === "delivery.gate" && last.reason === reason
      ? []
      : [{ kind: "delivery.gate", origin: "hub", thread, reason }];
  });
}

// Called under the sweep and worker locks. Only one project delivery may await checks/merge.
// Re-evaluate mutable inputs under the ledger lock before issuing a snapshot-specific receipt.
function autoDelivery(
  dir: string,
  project: string,
  view: ThreadView,
  env: NodeJS.ProcessEnv,
  ssh?: SshGate,
) {
  const { thread } = view;
  try {
    const events = readEvents(dir, project);
    const record = readRecord(dir, view.casmId!);
    if (!autoAuthorized(readConfig(dir, project), events))
      throw failure(4, "端末または passkey による自動取り込みの設定承認が必要です");
    autoReady(view, record);
    const plan = deliveryPlan(dir, project, thread, env);
    if (plan.intermediate) throw failure(4, "中間統合先が指定されています");
    if (!record.worktree) throw failure(4, "作業の開始コミットを確認できません");
    if (!plan.remote) throw failure(4, "origin が未設定です");
    checkTree(plan, env);
    const base = latestBase(plan.repo, plan.target, env);
    const tree = record.worktree;
    const conflicts = inspectCandidate(dir, project, thread, events, plan, tree.base, base, env);
    if (conflicts) {
      const report = reviewReport(events, view);
      if (!report)
        throw failure(4, "デフォルトブランチとの衝突があります。hub が報告時に自動展開の条件を確認します");
      if (report.conflictDeferred) throw failure(4, String(report.reviewIssue));
      returnLateConflict(dir, project, view, record, plan, base, conflicts, env, true);
      return;
    }
    const proof = !record.cloud && contentMerged(dir, project, thread, events, plan, base, env);
    if (!proof && view.delivery?.stage !== "review") return;
    if (proof && plan.previousRemoteHead && plan.previousRemoteHead !== plan.head)
      throw failure(4, "リモートブランチの先端が作業結果と異なります");
    if (
      !proof &&
      !ancestor(plan.repo, base, plan.head, env) &&
      !ancestor(plan.repo, plan.head, base, env) &&
      !(
        readConfig(dir, project).release &&
        canMechanicalSync(plan.repo, plan.head, base, record.worktree.base, env)
      )
    ) {
      if (verifyOf(events, thread)?.state === "running") throw failure(4, "verify を実行中です");
      const history = events.filter((e) => e.thread === thread);
      updateWorktree(
        dir,
        thread,
        plan,
        record,
        env,
        base,
        history,
        recordProgress(dir, project, thread, plan, history),
      );
      return "updated" as const;
    }
    return appendEvents(dir, project, (latest) => {
      const config = readConfig(dir, project);
      if (
        !autoAuthorized(config, latest) ||
        config.archivedAt ||
        latest.some(
          (e) => e.kind === "delivery.approved" && approvedDelivery(latest, e.thread!) === e,
        )
      )
        return [];
      autoReady(deriveThread(latest, thread, recordLookup(dir)), record);
      if (deliveryPlan(dir, project, thread, env).id !== plan.id)
        throw failure(4, "納品案が変わりました");
      if (verifyConfigInvalid(config)) throw failure(4, VERIFY_CONFIG_INVALID);
      if (!verifiedFor(latest, thread, plan.head, config))
        throw failure(4, "最新コミットの verify が通過していません");
      return [
        {
          kind: "delivery.approved",
          origin: "hub",
          auto: true,
          ...(proof && { contentMerged: proof }),
          policyRevision: config.policyRevision ?? 0,
          thread,
          plan,
          base,
          verdict: "adopted",
        },
      ];
    })[0];
  } catch (error) {
    if (isSshLocked(error)) ssh?.wait(thread, error);
    recordGate(dir, project, thread, (error as Error).message);
  }
}

// A coordinator may unblock a local worker once. Bind the request to the
// stopped turn, and record the wake-up with the same receipt as the merge.
function syncProgress(progress: Progress, request: Event): Progress {
  return (stage, detail, extra = []) => {
    const notices = [...extra];
    if (stage === "review" || stage === "stopped")
      notices.push({
        kind: "message",
        origin: "hub",
        thread: String(request.thread),
        from: "coord",
        text:
          stage === "review"
            ? "デフォルトブランチを取り込みました。作業を再開してください。"
            : "デフォルトブランチを取り込めませんでした。調整役に状況を報告してください。",
      });
    progress(stage, { ...detail, syncRequest: request.seq }, notices);
  };
}

function syncBlocked(
  dir: string,
  project: string,
  thread: string,
  record: SessionRecord,
  request: Event,
  env: NodeJS.ProcessEnv,
) {
  const events = readEvents(dir, project);
  const view = deriveThread(events, thread, recordLookup(dir));
  const history = events.filter((e) => e.thread === thread);
  if (
    !waitingForSync(view) ||
    view.casmId !== request.worker ||
    view.turns !== request.workerTurn ||
    !record.worktree ||
    record.cloud ||
    record.worktree.head !== request.head ||
    approvedDelivery(events, thread) ||
    verifyOf(events, thread)?.state === "running" ||
    history.some((e) => e.seq > request.seq && e.kind === "delivery.progress")
  )
    return false;
  let progress: Progress | undefined;
  try {
    const plan = deliveryPlan(dir, project, thread, env);
    progress = syncProgress(recordProgress(dir, project, thread, plan, history), request);
    if (plan.intermediate) throw failure(4, "中間統合先が指定されています");
    checkTree(plan, env);
    if (
      repoGit(record.worktree.path, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], env)
        .status !== 1
    )
      throw failure(4, "別のマージが進行中です");
    const base = latestBase(plan.repo, plan.defaultBranch, env);
    if (ancestor(plan.repo, base, plan.head, env)) {
      append(dir, project, {
        kind: "message",
        origin: "hub",
        thread,
        from: "coord",
        syncRequest: request.seq,
        text: "デフォルトブランチは取り込み済みです。作業を再開してください。",
      });
      return false;
    }
    updateWorktree(dir, thread, plan, record, env, base, history, progress);
  } catch (error) {
    if (isSshLocked(error)) throw error;
    if (progress) progress("stopped", { reason: (error as Error).message });
    else
      append(dir, project, {
        kind: "report",
        origin: "hub",
        thread: "coord",
        about: thread,
        syncRequest: request.seq,
        state: "blocked",
        reason: "デフォルトブランチを取り込めませんでした。" + (error as Error).message,
      });
  }
  return true;
}

// The worker no longer owns the tree. Record the inspection and any carried
// approval together, so a restart cannot publish an uninspected replacement.
function reconsider(dir: string, project: string, view: ThreadView, env: NodeJS.ProcessEnv) {
  const { thread, delivery } = view;
  const head = delivery?.head;
  if (
    !head ||
    !delivery?.review ||
    view.state !== "review_ready" ||
    view.undelivered.length ||
    view.cards.some(isOpen)
  )
    return;
  const events = readEvents(dir, project);
  const pending = suspended(events, thread);
  if (!pending) return;
  const { approval, conflict } = pending;
  if (
    events.some(
      (e) =>
        e.thread === thread &&
        e.kind === "delivery.resolution" &&
        e.head === head &&
        e.seq > conflict.seq &&
        !staleResolution(events, e),
    )
  )
    return;
  const config = readConfig(dir, project);
  const verify = verifyConfig(config);
  const verification = verifyOf(events, thread);
  if (
    verify &&
    !needsVerifyApproval(view, config, events) &&
    (verification?.commit !== head || verification.state === "running")
  )
    return;
  const comparison = assessment(events, thread, head, env);
  if (!comparison) return;
  const old = approval.plan as DeliveryPlan;
  const base = String(conflict.base);
  let plan: DeliveryPlan | undefined;
  if (comparison.reason === "same") {
    try {
      const next = deliveryPlan(dir, project, thread, env);
      checkTree(next, env);
      const stable = (p: DeliveryPlan) => {
        const {
          id: _id,
          head: _head,
          previousRemoteHead: _previous,
          message: _message,
          ...rest
        } = p;
        return rest;
      };
      if (
        verify &&
        approval.verifyKey === verifyKey(verify) &&
        verifiedFor(events, thread, head, config) &&
        (!verify.screenshot || (comparison.beforeImage && comparison.afterImage)) &&
        old.message &&
        old.localBranch &&
        !old.cloudSource &&
        !old.intermediate &&
        !next.hostVerify &&
        old.head === conflict.head &&
        next.head === head &&
        isDeepStrictEqual(stable(old), stable(next)) &&
        (next.previousRemoteHead === old.previousRemoteHead ||
          next.previousRemoteHead === old.head) &&
        typeof approval.base === "string" &&
        ancestor(old.repo, approval.base, base, env) &&
        !events.some(
          (e) =>
            e.thread === thread &&
            e.seq > approval.seq &&
            ([
              "thread.base",
              "thread.target",
              "delivery.hold",
              "protocol.rejected",
              "card.answered",
              "ask",
            ].includes(e.kind) ||
              (e.kind === "message" && (e.origin !== "hub" || e.deliveryConflict !== true)) ||
              (e.kind === "delivery.progress" && e.seq > conflict.seq)),
        )
      ) {
        // Keep the approved publication text even if the worker supplied a new PR summary.
        const { id: _id, ...body } = next;
        body.message = old.message;
        plan = { ...body, id: sha(JSON.stringify([project, thread, view.casmId, body])) };
      }
    } catch (error) {
      if (isSshLocked(error)) throw error;
    }
    if (!plan) {
      comparison.reason = "unknown";
      comparison.focus = "承認時の納品条件をすべて確認できません。今の納品案で進めますか？";
    }
  }
  appendEvents(dir, project, (latest) => {
    if (latest.at(-1)?.seq !== events.at(-1)?.seq) return [];
    const receipt: NewEvent = {
      kind: "delivery.resolution",
      origin: "hub",
      thread,
      head,
      approval: approval.seq,
      resolution: comparison,
    };
    if (!plan) return [receipt];
    const current = readConfig(dir, project);
    const check = verifyConfig(current);
    if (
      !check ||
      verifyKey(check) !== approval.verifyKey ||
      !verifiedFor(latest, thread, head, current)
    )
      return [];
    return [
      receipt,
      {
        kind: "delivery.approved",
        origin: "hub",
        thread,
        plan,
        base,
        verifyKey: approval.verifyKey,
        inheritedFrom: approval.seq,
        signedPlan: approval.signedPlan ?? old,
        verdict: "adopted",
        reason: comparison.opinion,
      },
    ];
  });
}

export function resumeDeliveries(
  dir: string,
  project: string,
  views: ThreadView[],
  env: NodeJS.ProcessEnv,
  ssh?: SshGate,
) {
  const events = readEvents(dir, project);
  const automatic = readConfig(dir, project).delivery?.mode === "auto";
  const approvals = pendingApprovals(events);
  // A waiting head (including an SSH or worker lock) keeps its place across sweeps.
  const active = new Set<Event>();
  const destinations = new Set<string>();
  for (const approval of orderApprovals(events, [...approvals.values()], views, changedFiles(env))) {
    const destination = destinationOf(approval.plan as DeliveryPlan);
    if (!destinations.has(destination)) active.add(approval);
    destinations.add(destination);
    if (automatic) break;
  }
  let busy = approvals.size > 0;
  const candidates = new Set(
    automatic && !busy
      ? views.filter(
          (view) =>
            view.casmId &&
            view.handle &&
            !view.deliveryHold &&
            view.state === "review_ready" &&
            ["review", "conflict", "stopped"].includes(view.delivery?.stage ?? ""),
        )
      : [],
  );
  const candidate = worktreeCandidate(events, env);
  const ordered = orderPending(
    [...candidates],
    views,
    (view) => {
      const tree = readRecordIfPresent(dir, view.casmId!)?.worktree;
      return tree ? candidate(view, tree) : null;
    },
    changedFiles(env),
  );
  // Keep preparation and recovery in their original positions.
  let next = 0;
  for (const original of views) {
    const view = candidates.has(original) ? ordered[next++]! : original;
    if (ssh?.blocked(view.thread)) continue;
    if (view.delivery?.stage === "legacy") {
      try {
        auditAdoption(dir, project, view, env, events);
      } catch (error) {
        if (!isSshLocked(error)) throw error;
        ssh?.wait(view.thread, error);
      }
      continue;
    }
    if (!view.casmId || !view.handle || view.state === "done") continue;
    let approval = approvals.get(view.thread);
    if (approval && !active.has(approval)) continue;
    const last = events.findLast((e) => e.thread === view.thread && e.kind === "delivery.progress");
    const unfinishedUpdate = last?.stage === "updating" ? last : undefined;
    const request =
      waitingForSync(view) && !approval && !busy
        ? events.findLast(
            (e) =>
              e.thread === view.thread &&
              e.kind === "thread.sync" &&
              e.from === "coord" &&
              e.worker === view.casmId &&
              e.workerTurn === view.turns,
          )
        : undefined;
    const sync =
      request && !events.some((e) => e.syncRequest === request.seq) ? request : undefined;
    const evaluate = !busy && candidates.has(view);
    const resolved =
      !approval &&
      !unfinishedUpdate &&
      view.delivery?.stage === "review" &&
      suspended(events, view.thread);
    if (!resolved && !approval && !unfinishedUpdate && !evaluate && !sync) {
      if (automatic && !view.deliveryHold) continue;
      // Leave a rejected snapshot clean until someone requests another preview or
      // the worker returns a new turn. An explicit preview waiting for SSH may retry.
      const waiting = preparationWait(events, view.thread);
      if (
        last?.invalidated &&
        !last.held &&
        !waiting &&
        !events.some(
          (e) => e.thread === view.thread && e.kind === "turn.finished" && e.seq > last.seq,
        )
      )
        continue;
      if (
        (view.state === "review_ready" || (view.state === "idle" && waiting)) &&
        view.delivery?.stage === "review" &&
        verifyOf(events, view.thread)?.state !== "running"
      ) {
        const key = dir + "/" + project + "/" + view.thread + "/prepare" +
          (view.deliveryHold ? "/" + view.deliveryHold.seq + "/" + view.turns : "");
        if (waiting || (auditedAt.get(key) ?? 0) + 60_000 < Date.now()) {
          auditedAt.set(key, Date.now());
          try {
            prepareDelivery(dir, project, view.thread, env, !waiting);
          } catch (error) {
            if (error instanceof DeliveryDeferred) continue;
            if (isSshLocked(error)) {
              auditedAt.delete(key);
              ssh?.wait(view.thread, error);
              continue;
            }
            // A competing worker/approval owns its own next action. Keep real preparation
            // failures visible without overwriting a conflict expanded during this call.
            const latest = readEvents(dir, project);
            if (
              !approvedDelivery(latest, view.thread) &&
              latest.at(-1)?.seq === events.at(-1)?.seq &&
              !(error as Failure).lock &&
              (error as Error).message !== "verify を実行中です"
            )
              append(dir, project, {
                kind: "delivery.progress",
                origin: "hub",
                thread: view.thread,
                stage: "stopped",
                reason: (error as Error).message,
              });
          }
        }
      }
      continue;
    }
    let release;
    try {
      release = acquireLock(dir, view.handle, true);
    } catch {
      continue;
    }
    try {
      const record = readRecord(dir, view.casmId);
      if (record.status !== "done") continue;
      if (resolved) {
        reconsider(dir, project, view, env);
        continue;
      }
      if (evaluate) {
        const result = autoDelivery(dir, project, view, env, ssh);
        if (!result) continue;
        busy = true;
        if (result === "updated") continue;
        approval = result;
      }
      if (approval) advance(dir, project, view.thread, approval, record, env);
      else if (unfinishedUpdate) {
        const history = events.filter((e) => e.thread === view.thread);
        const plan = unfinishedUpdate.plan as DeliveryPlan;
        const write = recordProgress(dir, project, view.thread, plan, history);
        const requested = history.find(
          (e) => e.kind === "thread.sync" && e.seq === unfinishedUpdate.syncRequest,
        );
        const progress = requested ? syncProgress(write, requested) : write;
        try {
          const tree = record.worktree;
          if (!tree) throw failure(4, "worktree がありません");
          const current = git(tree.path, ["rev-parse", "HEAD"], env);
          if (
            (requested
              ? !waitingForSync(view) ||
                requested.worker !== view.casmId ||
                requested.workerTurn !== view.turns
              : view.deliveryHold) &&
            current === plan.head &&
            repoGit(tree.path, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], env).status === 1
          ) {
            write("review");
            continue;
          }
          if (current === plan.head)
            updateWorktree(
              dir,
              view.thread,
              plan,
              record,
              env,
              String(unfinishedUpdate.base),
              history,
              progress,
            );
          else if (
            git(tree.path, ["show", "-s", "--format=%P", current], env) ===
            plan.head + " " + unfinishedUpdate.base
          ) {
            finishSync(dir, record, plan, current, String(unfinishedUpdate.base), progress, env);
          } else throw failure(4, "デフォルトブランチの取り込み中に head が変わりました");
        } catch (error) {
          if (isSshLocked(error)) throw error;
          progress("stopped", { reason: (error as Error).message });
        }
      } else if (sync) {
        busy = syncBlocked(dir, project, view.thread, record, sync, env);
      }
    } catch (error) {
      if (!isSshLocked(error)) throw error;
      ssh?.wait(view.thread, error);
    } finally {
      release();
    }
  }
}
