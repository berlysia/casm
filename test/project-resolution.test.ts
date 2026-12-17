import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { readRecord, saveRecord } from "../src/state.ts";
import { assessment, inspectResolution, reviewerFor } from "../src/project/resolution.ts";
import { addRows, type Band } from "../src/project/web/client/image-difference.ts";
import { resolutionScopes } from "../src/project/web/client/model/delivery.ts";
import { approvedDelivery } from "../src/project/delivery-state.ts";
import { decisionsOf } from "../src/project/derive.ts";
import { resolutionShots } from "../src/project/files.ts";
import { append, policyOf, readConfig, setVerify } from "../src/project/store.ts";
import { startVerifies, verifyOf } from "../src/project/verify.ts";
import { git, until } from "./helpers.ts";
import { projectBox } from "./project-helpers.ts";
import { check } from "../src/project/protocol.ts";
import type { Event, Resolution } from "../src/project/types.ts";
import { fixture } from "./project-delivery-fixture.ts";
import { recordTaintClear } from "../src/project/taint-clear.ts";

test("a verified independent comparison carries only the exact resolution", async (t) => {
  const w = await fixture(t);
  const config = setVerify(w.dir, "demo", { command: ["node", "--version"] });
  const verify = async (head: string) => {
    startVerifies(w.dir, w.env, "demo", config, [w.view()]);
    await until(
      () =>
        verifyOf(w.events(), w.thread)?.commit === head &&
        verifyOf(w.events(), w.thread)?.state === "passed",
      10000,
    );
  };
  const thread = w.thread;
  const path = w.tree.path;
  const first = w.tree.head;
  await verify(first);
  w.approve(w.plan().id);
  const approval = approvedDelivery(w.events(), thread)!;
  w.run({ WAIT_CHECKS: "1" });
  const base = w.advance("out.txt");
  w.run({ PR_BEHIND: "1" });
  const message = w.events().findLast((e) => e.deliveryConflict)!;
  assert.ok(message);
  assert.equal(approvedDelivery(w.events(), thread), undefined);
  const left = git(path, "show", "HEAD:out.txt");
  writeFileSync(join(path, "out.txt"), left + "\nupstream\n");
  git(path, "add", "out.txt");
  git(path, "commit", "-m", "resolve");
  const head = git(path, "rev-parse", "HEAD");
  assert.equal(inspectResolution(path, first, base, head), undefined);
  const record = readRecord(w.dir, w.casmId);
  record.worktree!.head = head;
  saveRecord(w.dir, record);
  append(w.dir, "demo", { kind: "delivered", origin: "hub", thread, seqs: [message.seq] });
  append(w.dir, "demo", {
    kind: "state",
    origin: "agent",
    thread,
    casmId: w.casmId,
    turn: 2,
    state: "review_ready",
  });
  append(w.dir, "demo", {
    kind: "turn.finished",
    origin: "hub",
    thread,
    casmId: w.casmId,
    turn: 2,
    status: "done",
    head,
  });
  assert.equal(w.view().delivery?.stage, "review");
  await verify(head);
  const inspect = () => assessment(w.events(), thread, head, w.env);
  assert.equal(inspect()?.reason, "unknown");
  const request = append(w.dir, "demo", {
    kind: "thread.requested",
    origin: "agent",
    thread: "coord",
    workKind: "review",
    after: [thread],
  });
  const reviewer = "t-00000001";
  append(w.dir, "demo", {
    kind: "thread.created",
    origin: "hub",
    thread: reviewer,
    requestSeq: request.seq,
  });
  assert.equal(reviewerFor(w.events(), thread, thread), false);
  append(w.dir, "demo", {
    kind: "resolution.check",
    origin: "agent",
    thread: reviewer,
    about: thread,
    head,
    result: "same",
    summary: "両方を残した",
    before: left,
    after: left,
    unchanged: "動き",
    opinion: "点検済み",
  });
  assert.equal(inspect()?.reason, "unknown");
  append(w.dir, "demo", {
    kind: "report",
    origin: "hub",
    thread: "coord",
    about: reviewer,
    state: "review_ready",
  });
  assert.equal(inspect()?.reason, "same");
  const stale = w.events().map((e) => (e.kind === "resolution.check" ? { ...e, head: first } : e));
  assert.equal(assessment(stale, thread, head, w.env)?.reason, "unknown");
  const events = w.events();
  const external = assessment(
    [...events, { ...message, seq: events.at(-1)!.seq + 1, taintSource: "direct" }],
    thread,
    head,
    w.env,
  );
  assert.equal(external?.reason, "external");
  // A read the person lifted afterwards no longer stops the comparison; a later read does.
  const read = { ...message, seq: events.at(-1)!.seq + 1, taintSource: "direct" };
  const lifted = {
    kind: "taint.cleared",
    origin: "human" as const,
    assurance: "tty",
    thread,
    seq: read.seq + 1,
    at: read.at,
    v: read.v,
    through: read.seq,
    reason: "確認した",
  };
  assert.equal(assessment([...events, read, lifted], thread, head, w.env)?.reason, "same");
  const again = { ...message, seq: lifted.seq + 1, taintSource: "direct" };
  const back = assessment([...events, read, lifted, again], thread, head, w.env);
  assert.equal(back?.reason, "external");
  assert.match(back?.focus ?? "", /直接外部を参照しました/);
  append(w.dir, "demo", {
    kind: "thread.reviewed",
    origin: "agent",
    from: "coord",
    thread,
    head,
    checks: "確認済み",
  });
  w.run();
  const receipt = approvedDelivery(w.events(), thread);
  assert.equal(receipt?.inheritedFrom, approval.seq, JSON.stringify(w.events().slice(-2)));
  assert.ok(w.events().some((e) => e.kind === "delivery.resolution"));
  assert.equal(decisionsOf(w.events(), [w.view()], policyOf(config)).counts.delivery, 0);
  w.run({ PR_REFRESH: "1" });
  assert.equal(w.view().state, "done", JSON.stringify(w.view().delivery));
});

test("an external comparison is compared again after the person lifts the marks", async (t) => {
  const w = await fixture(t);
  const config = setVerify(w.dir, "demo", { command: ["node", "--version"] });
  const verify = async (head: string) => {
    startVerifies(w.dir, w.env, "demo", config, [w.view()]);
    await until(
      () =>
        verifyOf(w.events(), w.thread)?.commit === head &&
        verifyOf(w.events(), w.thread)?.state === "passed",
      10000,
    );
  };
  const thread = w.thread;
  const path = w.tree.path;
  const first = w.tree.head;
  await verify(first);
  w.approve(w.plan().id);
  const approval = approvedDelivery(w.events(), thread)!;
  w.run({ WAIT_CHECKS: "1" });
  w.advance("out.txt");
  w.run({ PR_BEHIND: "1" });
  const message = w.events().findLast((e) => e.deliveryConflict)!;
  assert.ok(message);
  const left = git(path, "show", "HEAD:out.txt");
  writeFileSync(join(path, "out.txt"), left + "\nupstream\n");
  git(path, "add", "out.txt");
  git(path, "commit", "-m", "resolve");
  const head = git(path, "rev-parse", "HEAD");
  const record = readRecord(w.dir, w.casmId);
  record.worktree!.head = head;
  saveRecord(w.dir, record);
  append(w.dir, "demo", { kind: "delivered", origin: "hub", thread, seqs: [message.seq] });
  append(w.dir, "demo", {
    kind: "state",
    origin: "agent",
    thread,
    casmId: w.casmId,
    turn: 2,
    state: "review_ready",
  });
  append(w.dir, "demo", {
    kind: "turn.finished",
    origin: "hub",
    thread,
    casmId: w.casmId,
    turn: 2,
    status: "done",
    head,
  });
  await verify(head);
  // A later turn read outside and left the head as it was.
  append(w.dir, "demo", {
    kind: "state",
    origin: "agent",
    thread,
    casmId: w.casmId,
    turn: 3,
    state: "review_ready",
  });
  const read = append(w.dir, "demo", {
    kind: "turn.finished",
    origin: "hub",
    thread,
    casmId: w.casmId,
    turn: 3,
    status: "done",
    head,
    tainted: true,
    taintSource: "direct",
  });
  const request = append(w.dir, "demo", {
    kind: "thread.requested",
    origin: "agent",
    thread: "coord",
    workKind: "review",
    after: [thread],
  });
  const reviewer = "t-00000003";
  append(w.dir, "demo", {
    kind: "thread.created",
    origin: "hub",
    thread: reviewer,
    requestSeq: request.seq,
  });
  append(w.dir, "demo", {
    kind: "resolution.check",
    origin: "agent",
    thread: reviewer,
    about: thread,
    head,
    result: "same",
    summary: "両方を残した",
    before: left,
    after: left,
    unchanged: "動き",
    opinion: "点検済み",
  });
  append(w.dir, "demo", {
    kind: "report",
    origin: "hub",
    thread: "coord",
    about: reviewer,
    state: "review_ready",
  });
  append(w.dir, "demo", {
    kind: "thread.reviewed",
    origin: "agent",
    from: "coord",
    thread,
    head,
    checks: "確認済み",
  });
  const decisions = () => decisionsOf(w.events(), [w.view()], policyOf(readConfig(w.dir, "demo")));
  const resolutions = () => w.events().filter((e) => e.kind === "delivery.resolution");

  // The hub's comparison stops at the read outside, and the person is asked.
  w.run();
  assert.deepEqual(
    resolutions().map((e) => (e.resolution as { reason: string }).reason),
    ["external"],
  );
  assert.equal(approvedDelivery(w.events(), thread), undefined);
  const asked = decisions().items.find((item) => item.thread === thread);
  assert.ok(asked?.kind === "delivery", JSON.stringify(asked));
  assert.equal(asked.resolution?.reason, "external");

  // The person lifts the mark; the stale verdict is no longer shown while the hub compares again.
  const cleared = recordTaintClear(w.dir, "demo", thread, "読んだ資料を確認した", {
    assurance: "tty",
  });
  assert.equal(cleared.through, read.seq);
  assert.equal(
    decisions().items.some((item) => item.kind === "delivery" && item.thread === thread),
    false,
  );

  // The hub compares again, keeps the old record, and carries the approval over.
  w.run();
  assert.deepEqual(
    resolutions().map((e) => (e.resolution as { reason: string }).reason),
    ["external", "same"],
  );
  const receipt = approvedDelivery(w.events(), thread);
  assert.equal(receipt?.inheritedFrom, approval.seq, JSON.stringify(w.events().slice(-2)));
  assert.equal(decisions().counts.delivery, 0);
  w.run({ PR_REFRESH: "1" });
  assert.equal(w.view().state, "done", JSON.stringify(w.view().delivery));
});

test("a changed behavior is actionable even when the policy is automatic", async (t) => {
  const w = await fixture(t);
  const thread = w.thread;
  const plan = w.plan();
  w.approve(plan.id);
  const base = w.advance("out.txt");
  w.run();
  const message = w.events().findLast((e) => e.deliveryConflict)!;
  assert.ok(message);
  const path = w.tree.path;
  writeFileSync(join(path, "out.txt"), "new behavior\n");
  git(path, "add", "out.txt");
  git(path, "commit", "-m", "different result");
  const head = git(path, "rev-parse", "HEAD");
  assert.ok(inspectResolution(path, plan.head, base, head));
  const record = readRecord(w.dir, w.casmId);
  record.worktree!.head = head;
  saveRecord(w.dir, record);
  append(w.dir, "demo", { kind: "delivered", origin: "hub", thread, seqs: [message.seq] });
  append(w.dir, "demo", {
    kind: "state",
    origin: "agent",
    thread,
    casmId: w.casmId,
    turn: 2,
    state: "review_ready",
  });
  append(w.dir, "demo", {
    kind: "turn.finished",
    origin: "hub",
    thread,
    casmId: w.casmId,
    turn: 2,
    status: "done",
    head,
  });
  const request = append(w.dir, "demo", {
    kind: "thread.requested",
    origin: "agent",
    thread: "coord",
    workKind: "review",
    after: [thread],
  });
  const reviewer = "t-00000002";
  append(w.dir, "demo", {
    kind: "thread.created",
    origin: "hub",
    thread: reviewer,
    requestSeq: request.seq,
  });
  append(w.dir, "demo", {
    kind: "resolution.check",
    origin: "agent",
    thread: reviewer,
    about: thread,
    head,
    result: "behavior",
    summary: "出力が変わります",
    before: "old",
    after: "new",
    unchanged: "ファイル名",
    opinion: "出力を比較",
  });
  append(w.dir, "demo", {
    kind: "report",
    origin: "hub",
    thread: "coord",
    about: reviewer,
    state: "review_ready",
  });
  append(w.dir, "demo", {
    kind: "thread.reviewed",
    origin: "agent",
    from: "coord",
    thread,
    head,
    checks: "点検済み",
  });
  w.run();
  w.run();
  assert.equal(approvedDelivery(w.events(), thread), undefined);
  assert.equal(w.events().filter((e) => e.kind === "delivery.resolution").length, 1);
  const result = decisionsOf(w.events(), [w.view()], {
    ...policyOf(readConfig(w.dir, "demo")),
    delivery: { mode: "auto" },
  });
  assert.equal(result.counts.total, 1);
  assert.equal(result.counts.delivery, 1);
  assert.equal(result.counts.rechecking, 0);
  const item = result.items[0];
  assert.ok(item?.kind === "delivery");
  assert.equal(item.resolution?.reason, "behavior");
  assert.match(item.resolution!.diff, /new behavior/);
  assert.deepEqual(item.shots, []);
});

test("resolution comparison rejects edits outside a conflict, invented lines and changes to permissions", (t) => {
  for (const name of ["notes.md", "permissions.ts"]) {
    const box = projectBox();
    t.after(box.cleanup);
    const run = (...args: string[]) => git(box.repo, ...args);
    const start = run("rev-parse", "HEAD");
    const write = (file: string, text: string) => {
      writeFileSync(join(box.repo, file), text);
      run("add", file);
    };

    write(name, "left\nend\n");
    run("commit", "-m", "first");
    const first = run("rev-parse", "HEAD");
    run("switch", "--detach", start);
    write(name, "right\nend\n");
    run("commit", "-m", "base");
    const base = run("rev-parse", "HEAD");
    const inspect = (text: string) => {
      write(name, text);
      const head = run(
        "commit-tree",
        run("write-tree"),
        "-p",
        first,
        "-p",
        base,
        "-m",
        "resolution",
      );
      return inspectResolution(box.repo, first, base, head);
    };
    if (name === "permissions.ts") {
      assert.match(inspect("left\nright\nend\n")!, /権限/);
      continue;
    }
    assert.equal(inspect("right\nleft\nend\n"), undefined);
    assert.ok(inspect("left\nextra\nright\nend\n"));
    assert.ok(inspect("left\nright\nedited\n"));
    write("unrelated", "changed");
    assert.match(inspect("left\nright\nend\n")!, /外/);
  }
});

test("even a same verdict cannot carry approval across sensitive conflict lines", (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const run = (...args: string[]) => git(box.repo, ...args);
  const start = run("rev-parse", "HEAD");
  const commit = (text: string, ...parents: string[]) => {
    writeFileSync(join(box.repo, "work.ts"), text);
    run("add", "work.ts");
    return run(
      "commit-tree",
      run("write-tree"),
      ...parents.flatMap((p) => ["-p", p]),
      "-m",
      "test",
    );
  };
  const thread = "t-00000001";
  const reviewer = "t-00000002";
  const event = { v: 1, at: "", thread, origin: "hub" } as const;
  const mismatches: string[] = [];
  const cases: [string, string, string?, string?, string?][] = [
    ["fs.rmSync(path);", "authority"],
    ["spawnSync(command);", "authority"],
    ["readSecret();", "authority"],
    ["readToken();", "authority"],
    ["check(actor);", "authority"],
    ["check(event.origin);", "authority"],
    ["check(signedBy);", "authority"],
    [
      "opts.force = true;",
      "authority",
      "// " + "x".repeat(250) + "\n",
      "fs.rmSync(dir, opts);\n",
      "opts.recursive = false;",
    ],
    ["isHuman(e)", "authority"],
    ["e.ownerId", "authority"],
    ["inheritedFrom", "authority"],
    ["holdForReview", "authority"],
    ["deliveryHold", "authority"],
    ["tainted", "authority"],
    ["taintSource", "authority"],
    ['mode = "auto"', "authority"],
    ["gh pr merge", "authority"],
    ["git merge", "authority"],
    ["パスワード", "authority"],
    ["トークン", "authority"],
    ["認証", "authority"],
    ["鍵", "authority"],
    ["除去", "authority"],
    ["消す", "authority"],
    ["実行", "authority"],
    ["外部", "authority"],
    ["管理者", "authority"],
    ["format(original, refactor, scaleFactor);", "same"],
    ["updateLabel();", "same", "", "// " + "x".repeat(250) + "\nfs.rmSync(dir, opts);\n"],
  ];
  for (const [line, expected, prefix = "", suffix = "", other = "update();"] of cases) {
    const base = commit(prefix + other + "\n" + suffix, start);
    const first = commit(prefix + line + "\n" + suffix, start);
    const head = commit(prefix + line + "\n" + other + "\n" + suffix, first, base);
    const comparison = assessment(
      [
        {
          ...event,
          seq: 1,
          kind: "delivery.approved",
          origin: "human",
          plan: { repo: box.repo, head: first },
        },
        { ...event, seq: 2, kind: "delivery.progress", stage: "conflict", approval: 1, base },
        {
          ...event,
          seq: 3,
          kind: "thread.requested",
          thread: "coord",
          origin: "agent",
          workKind: "review",
          after: [thread],
        },
        { ...event, seq: 4, kind: "thread.created", thread: reviewer, requestSeq: 3 },
        {
          ...event,
          seq: 5,
          kind: "resolution.check",
          origin: "agent",
          thread: reviewer,
          about: thread,
          head,
          result: "same",
        },
        {
          ...event,
          seq: 6,
          kind: "report",
          thread: "coord",
          about: reviewer,
          state: "review_ready",
        },
      ],
      thread,
      head,
      process.env,
    );
    if (comparison?.reason !== expected)
      mismatches.push(`${line} expected ${expected}, got ${comparison?.reason}`);
  }
  assert.deepEqual(mismatches, []);
});

test("independent comparisons require a full head and a specific question for uncertainty", () => {
  const data = {
    kind: "resolution.check",
    about: "t-12345678",
    head: "a".repeat(40),
    result: "unknown",
    summary: "変更",
    before: "前",
    after: "今",
    unchanged: "同じ",
    opinion: "未確認",
    focus: "進めますか？",
  };
  assert.deepEqual(check(data, "thread"), data);
  assert.equal(typeof check({ ...data, head: "abc" }, "thread"), "string");
  assert.equal(typeof check({ ...data, focus: undefined }, "thread"), "string");
  assert.equal(typeof check(data, "coordinator"), "string");
});

test("authority and external comparisons name each side in its own field", () => {
  const data = {
    kind: "resolution.check",
    about: "t-12345678",
    head: "a".repeat(40),
    summary: "変更",
    before: "前",
    after: "今",
    unchanged: "同じ",
    opinion: "比較した",
  };
  const authority = { ...data, result: "authority", gained: "共有できる", lost: "なし" };
  const external = { ...data, result: "external", sources: "公式ガイド", used: "入力例" };
  assert.deepEqual(check(authority, "thread"), authority);
  assert.deepEqual(check(external, "thread"), external);
  assert.match(String(check({ ...authority, lost: undefined }, "thread")), /gained or lost/);
  assert.match(String(check({ ...external, used: undefined }, "thread")), /sources or used/);
  assert.equal(typeof check({ ...authority, gained: "x".repeat(301) }, "thread"), "string");
  // A pair begun in the new fields must be complete even when a focus is also written.
  const focus = "管理者の確認を経ずに共有できますか？";
  assert.match(String(check({ ...authority, lost: undefined, focus }, "thread")), /gained or lost/);
  assert.match(String(check({ ...external, sources: undefined, focus }, "thread")), /sources/);
});

test("older comparisons that describe authority or sources only in focus are still accepted", () => {
  const data = {
    kind: "resolution.check",
    about: "t-12345678",
    head: "a".repeat(40),
    summary: "変更",
    before: "前",
    after: "今",
    unchanged: "同じ",
    opinion: "比較した",
  };
  for (const [result, focus] of [
    ["authority", "新しくできること　編集者による共有。できなくなること　なし"],
    ["external", "読んだ資料　公式ガイド。使った箇所　入力例"],
  ]) {
    const older = { ...data, result, focus };
    assert.deepEqual(check(older, "thread"), older);
    assert.match(String(check({ ...data, result }, "thread")), /or focus/);
  }
});

function comparisonJudge(t: TestContext) {
  const box = projectBox();
  t.after(box.cleanup);
  const run = (...args: string[]) => git(box.repo, ...args);
  const start = run("rev-parse", "HEAD");
  const commit = (text: string, ...parents: string[]) => {
    writeFileSync(join(box.repo, "work.ts"), text);
    run("add", "work.ts");
    return run(
      "commit-tree",
      run("write-tree"),
      ...parents.flatMap((p) => ["-p", p]),
      "-m",
      "test",
    );
  };
  const thread = "t-00000001";
  const reviewer = "t-00000002";
  const event = { v: 1, at: "", thread, origin: "hub" } as const;
  const base = commit("update();\n", start);
  const first = commit("fs.rmSync(path);\n", start);
  const head = commit("fs.rmSync(path);\nupdate();\n", first, base);
  const judge = (fields: Record<string, string>, direct = false) =>
    assessment(
      [
        {
          ...event,
          seq: 1,
          kind: "delivery.approved",
          origin: "human",
          plan: { repo: box.repo, head: first },
        },
        { ...event, seq: 2, kind: "delivery.progress", stage: "conflict", approval: 1, base },
        {
          ...event,
          seq: 3,
          kind: "thread.requested",
          thread: "coord",
          origin: "agent",
          workKind: "review",
          after: [thread],
        },
        { ...event, seq: 4, kind: "thread.created", thread: reviewer, requestSeq: 3 },
        {
          ...event,
          seq: 5,
          kind: "resolution.check",
          origin: "agent",
          thread: reviewer,
          about: thread,
          head,
          opinion: "比較した",
          ...fields,
        },
        {
          ...event,
          seq: 6,
          kind: "report",
          thread: "coord",
          about: reviewer,
          state: "review_ready",
        },
        ...(direct ? [{ ...event, seq: 7, kind: "message", taintSource: "direct" }] : []),
      ],
      thread,
      head,
      process.env,
    );
  return { judge, reviewer };
}

test("the approval model points to focus only for a matching legacy comparison", (t) => {
  const { judge } = comparisonJudge(t);
  const authority = { result: "authority", focus: "削除できる。できなくなることはない" };
  const external = {
    result: "external",
    focus: "読んだ資料　製品の用語集。使った箇所　ヘルプの見出しと本文の用語",
  };
  for (const account of [external, authority]) {
    const resolution = judge(account, account.result === "external");
    assert.ok(resolution);
    assert.equal(resolution.reason, account.result);
    assert.ok(resolution.focus.includes(account.focus));
    assert.equal(resolution.reviewerFocus, true);
    assert.equal(
      resolutionScopes(resolution).missing,
      "欄を分けた記載なし。上の注意点に点検役の説明があります",
    );
  }

  const other = judge(authority, true);
  assert.equal(other?.reason, "external");
  assert.equal(other.reviewerFocus, undefined);
  assert.equal(resolutionScopes(other).missing, "点検役の記載なし");
});

test("the reviewer's authority and source accounts reach the card as separate data", (t) => {
  const { judge, reviewer } = comparisonJudge(t);
  const told = judge({
    result: "authority",
    gained: "削除できる",
    lost: "なし",
    sources: "手引き",
  });
  assert.equal(told?.reason, "authority");
  assert.equal(told?.gained, "削除できる");
  assert.equal(told?.lost, "なし");
  assert.equal(told?.sources, "手引き");
  assert.equal(told?.used, undefined);
  assert.equal(told?.opinion, reviewer + "　比較した");
  assert.equal(told?.reviewerFocus, undefined);
  const sourced = judge({
    result: "authority",
    gained: "削除できる",
    lost: "なし",
    sources: "公式ガイド",
    used: "削除の確認文",
  });
  assert.equal(sourced?.sources, "公式ガイド");
  assert.equal(sourced?.used, "削除の確認文");
  // The hub can call a change sensitive on its own; the card then has no account to show.
  const silent = judge({ result: "same" });
  assert.equal(silent?.reason, "authority");
  assert.equal(silent?.gained, undefined);
  assert.equal(silent?.lost, undefined);
  assert.equal(silent?.reviewerFocus, undefined);
  const question = "共有してよいですか？";
  const modern = { result: "authority", gained: "共有できる", lost: "なし", focus: question };
  const mixed = judge(modern, true);
  assert.equal(mixed?.reason, "external");
  assert.ok(mixed.focus.includes(question));
  assert.equal(mixed.reviewerFocus, undefined);
  assert.equal(judge(modern)?.reviewerFocus, undefined);
  assert.equal(judge({ result: "unknown", focus: question }, true)?.reviewerFocus, undefined);
  const source = judge({ result: "external", focus: "公式ガイドを入力例に使用" }, true);
  assert.equal(source?.reviewerFocus, true);
  // An older check kept both sides in focus; the card says where to read them.
  const older = judge({ result: "authority", focus: "削除できる。できなくなることはない" });
  assert.equal(older?.gained, undefined);
  assert.equal(older?.reviewerFocus, true);
  assert.match(older!.focus, /削除できる。できなくなることはない/);
});

test("the pictures to compare come from the last check of each side, paired by scene", () => {
  const thread = "t-0000000a";
  const from = "a".repeat(40);
  const head = "b".repeat(40);
  const put = (seq: number, started: number, commit: string, sha256: string, scene?: string) => ({
    seq,
    v: 1,
    at: "2026-12-16T00:00:" + String(seq).padStart(2, "0") + "Z",
    kind: "file.put",
    origin: "hub" as const,
    thread,
    path: thread + "/verify-" + started + (scene ? "-" + scene : "") + ".png",
    started,
    commit,
    sha256,
    ...(scene && { scene }),
  });
  const approval = {
    seq: 10,
    v: 1,
    at: "2026-12-16T00:00:10Z",
    kind: "delivery.approved",
    origin: "human" as const,
    thread,
  };
  const events = [
    put(2, 1, from, "old"),
    put(5, 4, from, "list", "list"),
    put(6, 4, from, "gone", "gone"),
    put(7, 4, from, "sheet"),
    approval,
    // A check of the approved commit after the approval is not what the person saw.
    put(12, 11, from, "late"),
    put(15, 14, head, "list", "list"),
    put(16, 14, head, "added", "added"),
    put(17, 14, head, "sheet 2"),
    { ...put(18, 14, head, "theirs"), thread: "t-0000000b" },
    { ...put(19, 14, head, "worker"), origin: "agent" as const },
  ];
  const at = (seq: number) => "2026-12-16T00:00:" + String(seq).padStart(2, "0") + "Z";
  const path = (name: string) => thread + "/verify-" + name + ".png";
  const sides = { from, head };
  assert.deepEqual(resolutionShots(events, thread, approval, sides), [
    { before: { path: path("4"), at: at(7) }, after: { path: path("14"), at: at(17) } },
    { scene: "added", after: { path: path("14-added"), at: at(16) } },
    { scene: "gone", before: { path: path("4-gone"), at: at(6) } },
    {
      scene: "list",
      before: { path: path("4-list"), at: at(5) },
      after: { path: path("14-list"), at: at(15) },
      same: true,
    },
  ]);
  // A picture removed by retention leaves its side empty instead of a broken image.
  const sheet = events[3]!;
  const retired = {
    ...sheet,
    seq: 20,
    kind: "capture.retired",
    put: 7,
  };
  assert.deepEqual(resolutionShots([...events, retired], thread, approval, sides)[0], {
    after: { path: path("14"), at: at(17) },
  });
  assert.deepEqual(resolutionShots([], thread, approval, sides), []);
  // A record without its commits matches nothing, not the pictures that lack one too.
  const blank = events.map(({ commit: _commit, ...e }: Event) => e as Event);
  const missing = {} as Pick<Resolution, "from" | "head">;
  assert.deepEqual(resolutionShots(blank, thread, approval, missing), []);
});

test("differing rows of two pictures join into the places to look at", () => {
  const width = 2;
  const rows = 100;
  const before = new Uint8ClampedArray(width * 4 * rows);
  const after = before.slice();
  for (const y of [3, 4, 20, 80]) after[y * width * 4 + 5] = 1;
  const bands: Band[] = [];
  addRows(bands, before, after, width, 1000);
  assert.deepEqual(bands, [
    { top: 1003, bottom: 1021 },
    { top: 1080, bottom: 1081 },
  ]);
  const none: Band[] = [];
  addRows(none, before, before, width, 0);
  assert.deepEqual(none, []);
});
