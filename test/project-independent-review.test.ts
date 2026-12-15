import assert from "node:assert/strict";
import { test } from "node:test";
import { deliverySummary } from "../src/project/coordinator.ts";
import { decisionsOf } from "../src/project/derive.ts";
import { runHub } from "../src/project/hub.ts";
import {
  docsOrTestsOnly,
  independentReview,
  independentReviewLabel,
} from "../src/project/independent-review.ts";
import { reviewEvents } from "../src/project/review-hook.ts";
import { append, policyOf, readConfig, type Event, type NewEvent } from "../src/project/store.ts";
import type { ThreadView } from "../src/project/types.ts";
import { readRecord } from "../src/state.ts";
import { fixture } from "./project-delivery-fixture.ts";
import { hubOnce } from "./project-helpers.ts";

test("only a diff of documents and tests skips the independent check", () => {
  assert.equal(docsOrTestsOnly(["docs/project.md", "test/a.test.ts"]), true);
  assert.equal(docsOrTestsOnly(["README.md", "src/x.spec.tsx", "test/web-ui/scene.ts"]), true);
  assert.equal(docsOrTestsOnly(["docs/project.md", "src/project/hold.ts"]), false);
  assert.equal(docsOrTestsOnly(["notes.txt"]), false);
  assert.equal(docsOrTestsOnly([""]), false);
  assert.equal(docsOrTestsOnly([]), false);
});

let seq = 0;
const ev = (event: Record<string, unknown>): Event =>
  ({ v: 1, seq: ++seq, at: "2026-12-16T00:00:00.000Z", ...event }) as Event;
const held = {
  thread: "t-aaaaaaaa",
  state: "review_ready",
  casmId: "c1",
  turns: 1,
  deliveryHold: { seq: 1, at: "", origin: "human", reason: null },
} as unknown as ThreadView;
const ready = (extra: Record<string, unknown> = {}) =>
  ev({
    kind: "report",
    origin: "hub",
    thread: "coord",
    about: held.thread,
    state: "review_ready",
    casmId: "c1",
    turn: 1,
    ...extra,
  });

test("held work reads as missing, requested, reviewed or skipped from the ledger", () => {
  assert.equal(independentReview([ready()], { ...held, deliveryHold: null }), null);
  assert.equal(independentReview([ready()], { ...held, state: "working" }), null);
  assert.deepEqual(independentReview([ready({ docsOnly: true })], held), { state: "skipped" });
  assert.deepEqual(independentReview([ready({ docsOnly: false })], held), { state: "missing" });
  // A review of another thread, or other work waiting on this one, does not count.
  const other = ev({
    kind: "thread.requested",
    thread: "coord",
    workKind: "review",
    after: ["t-bbbbbbbb"],
  });
  const impl = ev({
    kind: "thread.requested",
    thread: "coord",
    workKind: "impl",
    after: [held.thread],
  });
  assert.deepEqual(independentReview([ready(), other, impl], held), { state: "missing" });
  const request = ev({
    kind: "thread.requested",
    thread: "coord",
    workKind: "review",
    after: [held.thread],
  });
  assert.deepEqual(independentReview([ready(), request], held), { state: "requested", by: [] });
  const created = ev({ kind: "thread.created", thread: "t-cccccccc", requestSeq: request.seq });
  const events = [ready(), request, created];
  assert.deepEqual(independentReview(events, held), { state: "requested", by: ["t-cccccccc"] });
  const done = ev({ kind: "report", thread: "coord", about: "t-cccccccc", state: "review_ready" });
  assert.deepEqual(independentReview([...events, done], held), {
    state: "reviewed",
    by: ["t-cccccccc"],
  });
  const closed = ev({ kind: "thread.closed", thread: "t-cccccccc" });
  assert.equal(independentReview([...events, closed], held)?.state, "reviewed");
  assert.equal(independentReviewLabel({ state: "missing" }), "独立した点検が未手配");
});

test("the ready report keeps whether the diff was documents and tests only", () => {
  const report: NewEvent = { kind: "report", origin: "hub", thread: "coord", about: held.thread };
  const config = {} as Parameters<typeof reviewEvents>[4];
  const run = (decision: Parameters<typeof reviewEvents>[0]) =>
    reviewEvents(decision, report, [], held, config, null, {})[0]!;
  assert.equal(run({ kind: "pass", docsOnly: true }).docsOnly, true);
  assert.equal(run({ kind: "pass", docsOnly: false }).docsOnly, false);
  assert.equal("docsOnly" in run({ kind: "pass" }), false);
  assert.equal(run({ kind: "escalate", reason: "x", docsOnly: true }).docsOnly, true);
});

test("held code changes tell the coordinator and the person that no independent check is arranged", async (t) => {
  const w = await fixture(t, '@casm {"kind":"hold.request","reason":"配色を確認"}\n');
  await runHub(w.dir, w.env, hubOnce);
  const report = w
    .events()
    .findLast((e) => e.kind === "report" && e.about === w.thread && e.state === "review_ready");
  assert.equal(report?.docsOnly, false);
  const summary = deliverySummary(w.dir, "demo");
  assert.match(summary, /配色を確認　独立した点検が未手配/);
  assert.match(summary, /"work":"review"/);
  // The person sees the delivery once the coordinator has looked at this head.
  append(w.dir, "demo", {
    kind: "thread.reviewed",
    thread: w.thread,
    origin: "agent",
    from: "coord",
    head: readRecord(w.dir, w.casmId).worktree!.head,
    checks: "確認済み",
  });
  const policy = policyOf(readConfig(w.dir, "demo"));
  const reason = () =>
    decisionsOf(w.events(), [w.view()], policy).items.find((i) => i.kind === "delivery")?.reason;
  assert.match(reason() ?? "", /独立した点検が未手配/);

  const request = append(w.dir, "demo", {
    kind: "thread.requested",
    origin: "agent",
    thread: "coord",
    agent: "codex",
    title: "点検",
    brief: "差分を読んで試す",
    mode: "worktree",
    workKind: "review",
    after: [w.thread],
  });
  append(w.dir, "demo", {
    kind: "thread.created",
    origin: "hub",
    thread: "t-dddddddd",
    requestSeq: request.seq,
    mode: "worktree",
  });
  assert.match(deliverySummary(w.dir, "demo"), /独立した点検の結果待ち（t-dddddddd）/);
  assert.doesNotMatch(deliverySummary(w.dir, "demo"), /"work":"review"/);
  append(w.dir, "demo", {
    kind: "report",
    origin: "hub",
    thread: "coord",
    about: "t-dddddddd",
    state: "review_ready",
  });
  assert.match(deliverySummary(w.dir, "demo"), /独立した点検あり（t-dddddddd）/);
  assert.doesNotMatch(reason() ?? "", /独立した点検/);
});
