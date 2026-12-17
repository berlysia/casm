// A conflict suspends publication. Only a fresh independent comparison and a verified
// two-parent resolution may carry the person's original decision to a different head.
import { devNull } from "node:os";
import { git, repoGit } from "./git.ts";
import { directTaints, directTaintReason, taintClearedOf } from "./taint-basis.ts";
import { retiredShots } from "./files.ts";
import type { DeliveryPlan, Event, Resolution, ResolutionShots } from "./types.ts";

export function suspended(events: Event[], thread: string) {
  const approval = events.findLast((e) => e.thread === thread && e.kind === "delivery.approved");
  if (
    !approval ||
    approval.auto ||
    !approval.plan ||
    (approval.origin !== "human" &&
      !(approval.origin === "hub" && typeof approval.inheritedFrom === "number"))
  )
    return;
  const conflict = events.findLast(
    (e) =>
      e.thread === thread &&
      e.kind === "delivery.progress" &&
      e.origin === "hub" &&
      e.seq > approval.seq &&
      e.stage === "conflict" &&
      e.approval === approval.seq,
  );
  if (conflict) return { approval, conflict };
}

export function reviewerFor(events: Event[], reviewer: string, target: string) {
  if (target === reviewer) return false;
  const created = events.find((e) => e.kind === "thread.created" && e.thread === reviewer);
  return (
    !!created &&
    events.some(
      (e) =>
        e.kind === "thread.requested" &&
        e.seq === created.requestSeq &&
        e.thread === "coord" &&
        e.workKind === "review" &&
        Array.isArray(e.after) &&
        e.after.includes(target),
    )
  );
}

const sensitiveOperation =
  /grant|access|role|policy|allow|deny|認可|許可|消去|送る|承諾|承認|chmod|chown|deploy|exec|curl|smtp|postmessage|approv|authoriz|permission|privilege|access.control|credential|passkey|webauthn|\bauth|delete|unlink|remove|\brm\b|rmdir|fetch|request|https?:|send|upload|publish|\bpush\b|権限|削除|外部送信|送信|公開/i;

// Keep short names separate from ordinary words such as format, refactor and original.
function sensitive(text: string) {
  return (
    sensitiveOperation.test(text) ||
    /\brmSync|rimraf|rmtree|trash|purge|erase|wipe|truncateSync|\btruncate\b|\bdrop\b|抹消|破棄/i.test(
      text,
    ) ||
    /spawn|child[_-]?process|\bfork\b|subprocess|\bshell\b/i.test(text) ||
    /secret|token|password|passwd|passphrase|private[_-]?key|api[_-]?key|bearer/i.test(text) ||
    /秘密|機密|パスワード|トークン|認証|鍵|除去|消す|実行|外部|管理者/.test(text) ||
    /inherit|hold|taint|human|owner|merge|\bauto\b/i.test(text) ||
    /Actor\b/.test(text) ||
    /\bactor|\borigin\b|principal|identity|signer|signed[_-]?by|signature|assurance|\bproof\b|vouched|user[_-]?id|本人|署名者/i.test(
      text,
    )
  );
}

// The unchanged prefix and suffix of each conflict must remain byte-identical.
// Match each line once, allowing the worker to interleave the two sides.
function sameLines(expected: string, actual: string) {
  if (expected === actual) return true;
  if (!actual.endsWith("\n")) return false;
  const counts = new Map<string, number>();
  for (const line of expected.split("\n")) counts.set(line, (counts.get(line) ?? 0) + 1);
  for (const line of actual.split("\n")) {
    const n = counts.get(line);
    if (!n) return false;
    counts.set(line, n - 1);
  }
  return [...counts.values()].every((n) => n === 0);
}

export function inspectResolution(
  repo: string,
  first: string,
  base: string,
  head: string,
  environment = process.env,
) {
  const env = { ...environment, GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: devNull };
  const read = (...args: string[]) => git(repo, args, env);
  const unknown = "衝突箇所だけを合わせたと確認できません";
  if (read("show", "-s", "--format=%P", head) !== first + " " + base) return unknown;
  const merge = repoGit(
    repo,
    [
      "-c",
      "merge.conflictStyle=merge",
      "-c",
      "merge.renormalize=false",
      "merge-tree",
      "--write-tree",
      "--name-only",
      "-z",
      first,
      base,
    ],
    env,
  );
  if (merge.status !== 1 || !merge.stdout.includes("\0\0") || merge.stdout.includes("\uFFFD"))
    return unknown;
  const [tree, ...files] = merge.stdout.split("\0\0")[0]!.split("\0");
  if (!tree || !files.length || files.length > 64) return unknown;
  const paths = repoGit(repo, ["diff", "--no-renames", "--name-only", "-z", tree, head], env);
  if (paths.status !== 0 || paths.stdout.includes("\uFFFD")) return unknown;
  const changed = paths.stdout.split("\0").filter(Boolean);
  if (changed.some((path) => !files.includes(path)))
    return "衝突したファイルの外にも変更があります";
  const blob = (ref: string, path: string) => {
    const result = repoGit(repo, ["cat-file", "blob", ref + ":" + path], env);
    if (result.status !== 0 || result.stdout.includes("\uFFFD") || result.stdout.includes("\0"))
      throw Error(unknown);
    return result.stdout;
  };
  for (const path of files) {
    if (sensitive(path)) return "承認・権限・削除・外部送信に関わる可能性があります";
    if (
      !read("ls-tree", tree, "--", ":(literal)" + path).startsWith("100644 blob ") ||
      !read("ls-tree", head, "--", ":(literal)" + path).startsWith("100644 blob ")
    )
      return unknown;
    const marked = blob(tree, path);
    const result = blob(head, path);
    if (sensitive(result) && !sensitive(marked))
      return "承認・権限・削除・外部送信に関わる可能性があります";
    let offset = 0,
      remaining = result,
      count = 0;
    for (const match of marked.matchAll(
      /^<<<<<<< [^\n]*\n([\s\S]*?)^=======\n([\s\S]*?)^>>>>>>> [^\n]*\n/gm,
    )) {
      const [block, left, right] = match;
      const context = 200;
      const end = match.index + block!.length;
      if (sensitive(marked.slice(Math.max(0, match.index - context), end + context)))
        return "承認・権限・削除・外部送信に関わる可能性があります";
      if (!left || !right || /^(<<<<<<<|=======|>>>>>>>)/m.test(left + right)) return unknown;
      const prefix = marked.slice(offset, match.index);
      if (!remaining.startsWith(prefix)) return "衝突箇所の外にも変更があります";
      remaining = remaining.slice(prefix.length);
      if (!sameLines(left + right, remaining.slice(0, left.length + right.length)))
        return "両方の変更をそのまま残したと確認できません";
      remaining = remaining.slice(left.length + right.length);
      offset = end;
      count++;
    }
    if (!count || remaining !== marked.slice(offset)) return unknown;
  }
}

// The pictures a person compares to answer the question about a resolved conflict: those of the
// last check at the approved head before the approval, and of the last one at the new head,
// paired by scene. Read from the ledger each time, so stored comparisons get them as well.
export function resolutionShots(
  events: Event[],
  thread: string,
  approval: Event,
  { from, head }: Pick<Resolution, "from" | "head">,
): ResolutionShots[] {
  const retired = retiredShots(events);
  const puts = events.filter(
    (e) =>
      e.kind === "file.put" &&
      e.origin === "hub" &&
      e.thread === thread &&
      e.started &&
      e.preview === undefined &&
      !retired.has(String(e.path)),
  );
  const taken = (commit: string, until = Infinity) => {
    const mine = puts.filter((e) => e.commit === commit && e.seq < until);
    const last = mine.at(-1)?.started;
    return new Map(
      mine.filter((e) => e.started === last).map((e) => [String(e.scene ?? ""), e] as const),
    );
  };
  const before = taken(from, approval.seq);
  const after = taken(head);
  const side = (e: Event) => ({ path: String(e.path), at: e.at });
  return [...new Set([...before.keys(), ...after.keys()])].toSorted().map((scene) => {
    const old = before.get(scene);
    const now = after.get(scene);
    return {
      ...(scene && { scene }),
      ...(old && { before: side(old) }),
      ...(now && { after: side(now) }),
      ...(!!old?.sha256 && old.sha256 === now?.sha256 && { same: true }),
    };
  });
}

// A comparison recorded as external before the person lifted the marks is compared again; the
// record stays in the ledger.
export function staleResolution(events: Event[], recorded: Event): boolean {
  return (
    (recorded.resolution as Resolution | undefined)?.reason === "external" &&
    events.some(
      (e) =>
        e.kind === "taint.cleared" &&
        e.origin === "human" &&
        e.thread === recorded.thread &&
        e.seq > recorded.seq,
    )
  );
}

export function assessment(
  events: Event[],
  thread: string,
  head: string,
  env: NodeJS.ProcessEnv,
): Resolution | undefined {
  const pending = suspended(events, thread);
  if (!pending) return;
  const { approval, conflict } = pending;
  const old = approval.plan as DeliveryPlan;
  const later = events.filter((e) => e.seq > approval.seq && e.thread === thread);
  const check = events.findLast(
    (e) =>
      e.kind === "resolution.check" &&
      e.origin === "agent" &&
      e.about === thread &&
      e.head === head &&
      e.seq > conflict.seq,
  );
  const reviewed =
    check?.thread &&
    reviewerFor(events, check.thread, thread) &&
    events.some(
      (e) =>
        e.kind === "report" &&
        e.origin === "hub" &&
        e.thread === "coord" &&
        e.casmId === check.casmId &&
        e.turn === check.turn &&
        !e.reviewIssue &&
        e.about === check.thread &&
        e.seq > check.seq &&
        e.state === "review_ready",
    )
      ? check
      : undefined;
  // Reads the person lifted no longer stop the comparison; a later read does, and the
  // reviewer's own report of outside reading stays in reviewed.
  const cleared = taintClearedOf(events.filter((e) => e.thread === thread));
  const direct = directTaints(cleared ? later.filter((e) => e.seq > cleared.through) : later);
  const base = String(conflict.base);
  let diff = "",
    issue: string | undefined;
  try {
    diff = git(old.repo, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", old.head, head], {
      ...env,
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_GRAFT_FILE: devNull,
    });
    issue = inspectResolution(old.repo, old.head, base, head, env);
  } catch {
    issue = "統合した差分を確認できません";
  }
  const sensitiveChange = issue?.startsWith("承認・");
  const reason: Resolution["reason"] = direct.length
    ? "external"
    : sensitiveChange
      ? "authority"
      : reviewed?.result === "same" && issue
        ? "unknown"
        : ((reviewed?.result ?? "unknown") as Resolution["reason"]);
  const shot = (commit: string) =>
    events.findLast(
      (e) =>
        e.kind === "file.put" &&
        e.origin === "hub" &&
        e.thread === thread &&
        e.commit === commit &&
        e.started &&
        (commit !== old.head || e.seq < approval.seq),
    )?.path as string | undefined;
  const beforeImage = shot(old.head),
    afterImage = shot(head);
  // The protocol requires focus in place of the pair only for the reviewer's own verdict.
  const focusDescribesScope =
    reviewed?.result === reason &&
    typeof reviewed.focus === "string" &&
    reviewed.focus !== "" &&
    ((reason === "authority" && !reviewed.gained && !reviewed.lost) ||
      (reason === "external" && !reviewed.sources && !reviewed.used));
  const focus = [
    issue,
    reason === "unknown" && reviewed?.result === "same" ? "この解消結果で進めますか？" : "",
    direct.length ? directTaintReason(direct) : "",
    reviewed?.focus,
    !reviewed ? "承認したときの動きと見た目が保たれていますか？" : "",
  ]
    .filter(Boolean)
    .join("\n");
  return {
    reason,
    focus,
    from: old.head,
    head,
    title: String(reviewed?.summary ?? "衝突を解いた後の動きを確認してください"),
    before: String(reviewed?.before ?? old.head.slice(0, 12)),
    after: String(reviewed?.after ?? head.slice(0, 12)),
    unchanged: String(reviewed?.unchanged ?? "未確認"),
    opinion: reviewed ? reviewed.thread + "　" + reviewed.opinion : "独立した点検結果がありません",
    ...Object.fromEntries(
      (["gained", "lost", "sources", "used"] as const).flatMap((key) => {
        const text: unknown = reviewed?.[key];
        return typeof text === "string" ? [[key, text]] : [];
      }),
    ),
    ...(focusDescribesScope && { reviewerFocus: true }),
    ...(beforeImage && { beforeImage }),
    ...(afterImage && { afterImage }),
    diff:
      diff.length > 32000
        ? diff.slice(0, 32000) + "\n… 以下省略"
        : diff || "差分を取得できませんでした",
  };
}
