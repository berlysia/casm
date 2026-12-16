// The person lifts a thread's read-outside marks (taint.cleared): only from the terminal or with a
// passkey, the marked records stay, and a later read outside marks the thread again.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import {
  approvalReason,
  automaticBlock,
  deliveryGate,
  deriveThread,
  type DecisionPolicy,
} from "../src/project/derive.ts";
import { append, readConfig, readEvents } from "../src/project/store.ts";
import { directTaintReason } from "../src/project/taint-basis.ts";
import { staleResolution } from "../src/project/resolution.ts";
import { recordTaintClear } from "../src/project/taint-clear.ts";
import { threadTimeline } from "../src/project/web/client/model/timeline.ts";
import { createEnrollToken } from "../src/project/web/credentials.ts";
import { createWebHandler } from "../src/project/web/server.ts";
import { cli } from "./helpers.ts";
import { projectBox, webJson } from "./project-helpers.ts";
import { SoftAuthenticator } from "./soft-authenticator.ts";

const thread = "t-1a2b3c4d";
const view = (dir: string) => deriveThread(readEvents(dir, "demo"), thread, () => null);

function readOutside(dir: string, turn: number) {
  return append(dir, "demo", {
    kind: "turn.finished",
    origin: "hub",
    thread,
    casmId: "c-1",
    turn,
    status: "done",
    tainted: true,
    taintSource: "direct",
    taintBasis: {
      calls: [
        {
          at: "2026-12-16T09:05:33.000Z",
          tool: "WebFetch",
          calls: [],
          targets: ["example.com"],
          outcome: "returned",
        },
      ],
      more: 0,
    },
  });
}
function created(dir: string) {
  append(dir, "demo", { kind: "thread.created", origin: "human", thread, mode: "worktree" });
}

test("the person's clearance lifts the marks, keeps the records, and a later read marks again", (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  created(box.dir);
  const marked = readOutside(box.dir, 1);
  assert.equal(view(box.dir).directTainted, true);
  assert.equal(view(box.dir).taintMark, marked.seq);
  assert.match(automaticBlock(view(box.dir)) ?? "", /直接外部を参照しました/);

  const cleared = recordTaintClear(box.dir, "demo", thread, "差分と報告を確認した", {
    assurance: "tty",
  });
  assert.equal(cleared.kind, "taint.cleared");
  assert.equal(cleared.through, marked.seq);
  assert.deepEqual(cleared.cleared, { direct: 1, inherited: false });
  const after = view(box.dir);
  assert.equal(after.tainted, false);
  assert.equal(after.directTainted, false);
  assert.equal(after.inheritedTainted, false);
  assert.deepEqual(after.directTaints, []);
  assert.equal(after.taintMark, null);
  assert.equal(after.taintCleared?.seq, cleared.seq);
  assert.equal(after.taintCleared?.reason, "差分と報告を確認した");
  assert.equal(automaticBlock(after), undefined);
  // The marked record is still in the ledger as it was.
  const kept = readEvents(box.dir, "demo").find((e) => e.seq === marked.seq)!;
  assert.equal(kept.tainted, true);
  assert.equal(kept.taintSource, "direct");
  // Nothing left to lift.
  assert.throws(
    () => recordTaintClear(box.dir, "demo", thread, "再度", { assurance: "tty" }),
    /取り消す外部参照の印がありません/,
  );

  // Reading outside again after the clearance marks the thread again, and says an earlier mark
  // was lifted.
  readOutside(box.dir, 2);
  const again = view(box.dir);
  assert.equal(again.directTainted, true);
  assert.equal(again.directTaints?.length, 1);
  assert.equal(again.directTaints?.[0]?.turn, 2);
  assert.match(automaticBlock(again) ?? "", /本人が以前の印を取り消しました/);
});

test("inherited marks are lifted the same way, and a later tainted input marks again", (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  created(box.dir);
  const input = append(box.dir, "demo", {
    kind: "message",
    origin: "agent",
    from: "coord",
    thread,
    text: "外部資料の要約",
    tainted: true,
    taintSource: "inherited",
  });
  assert.equal(view(box.dir).inheritedTainted, true);
  assert.equal(view(box.dir).taintMark, input.seq);
  recordTaintClear(box.dir, "demo", thread, "要約に指示が混ざっていない", { assurance: "tty" });
  assert.equal(view(box.dir).tainted, false);
  assert.equal(view(box.dir).inheritedTainted, false);
  append(box.dir, "demo", {
    kind: "message",
    origin: "agent",
    from: "coord",
    thread,
    text: "別の資料",
    tainted: true,
    taintSource: "inherited",
  });
  assert.equal(view(box.dir).tainted, true);
  assert.equal(view(box.dir).inheritedTainted, true);
});

test("stops recorded for reading outside end with the clearance; other stops and holds stay", (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  created(box.dir);
  const policy: DecisionPolicy = {
    spawnPolicy: "auto",
    autonomousSpawnLimit: 12,
    delivery: { mode: "auto" },
    coordinatorTurns: 10,
    authorized: true,
  };
  const reasonNow = () => {
    const events = readEvents(box.dir, "demo");
    const current = deriveThread(events, thread, () => null);
    return approvalReason(current, policy, deliveryGate(events, thread));
  };
  readOutside(box.dir, 1);
  const stopped = directTaintReason(view(box.dir).directTaints ?? []);
  // The hub's records of the stop: the delivery stage and the gate.
  append(box.dir, "demo", {
    kind: "delivery.progress",
    origin: "hub",
    thread,
    stage: "review",
    reason: stopped,
  });
  append(box.dir, "demo", { kind: "delivery.gate", origin: "hub", thread, reason: stopped });
  assert.equal(view(box.dir).delivery?.reason, stopped);
  assert.match(reasonNow() ?? "", /直接外部を参照しました/);

  recordTaintClear(box.dir, "demo", thread, "差分を確認した", { assurance: "tty" });
  assert.equal(deliveryGate(readEvents(box.dir, "demo"), thread), undefined);
  assert.equal(view(box.dir).delivery?.reason ?? null, null);
  assert.equal(reasonNow(), undefined);

  // A different stop recorded after the clearance stays.
  append(box.dir, "demo", {
    kind: "delivery.gate",
    origin: "hub",
    thread,
    reason: "納品先のブランチを確認できません",
  });
  assert.equal(reasonNow(), "納品先のブランチを確認できません");
  // So does the person's hold.
  append(box.dir, "demo", {
    kind: "delivery.hold",
    origin: "human",
    assurance: "tty",
    thread,
    hold: true,
    reason: "画面を確認",
  });
  assert.match(reasonNow() ?? "", /納品前に本人が確認/);

  // A stop for a read after the clearance is not lifted by the earlier clearance.
  readOutside(box.dir, 2);
  append(box.dir, "demo", {
    kind: "delivery.hold",
    origin: "human",
    assurance: "tty",
    thread,
    hold: false,
  });
  const again = directTaintReason(view(box.dir).directTaints ?? [], view(box.dir).taintCleared);
  append(box.dir, "demo", { kind: "delivery.gate", origin: "hub", thread, reason: again });
  assert.equal(deliveryGate(readEvents(box.dir, "demo"), thread)?.reason, again);
  assert.match(reasonNow() ?? "", /本人が以前の印を取り消しました/);
});

test("only the person can lift the marks, with a reason, on an open thread", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  created(box.dir);
  readOutside(box.dir, 1);
  const before = readEvents(box.dir, "demo").length;
  // A tailnet session alone could be a worker reaching the page through Tailscale Serve.
  assert.throws(
    () => recordTaintClear(box.dir, "demo", thread, "確認", { assurance: "tailnet", by: "o" }),
    /本人の端末または passkey/,
  );
  // A passkey proof counts only with the bound values of its challenge.
  assert.throws(
    () => recordTaintClear(box.dir, "demo", thread, "確認", { assurance: "passkey" }),
    /本人の端末または passkey/,
  );
  for (const reason of [undefined, "", "  ", "改行\nあり", "x".repeat(501)])
    assert.throws(
      () => recordTaintClear(box.dir, "demo", thread, reason, { assurance: "tty" }),
      /1〜500 字/,
    );
  assert.throws(
    () => recordTaintClear(box.dir, "demo", "coord", "確認", { assurance: "tty" }),
    /調整役/,
  );
  // An agent session (no terminal) cannot use the CLI either.
  const run = await cli(box.env, ["thread", "untaint", "demo", thread, "--reason", "確認"]);
  assert.equal(run.code, 13, run.stderr);
  assert.match(run.stderr, /thread untaint needs the person at a terminal/);
  assert.equal(readEvents(box.dir, "demo").length, before);
  assert.equal(view(box.dir).directTainted, true);

  append(box.dir, "demo", { kind: "thread.closed", origin: "human", thread, verdict: "adopted" });
  assert.throws(
    () => recordTaintClear(box.dir, "demo", thread, "確認", { assurance: "tty" }),
    /open thread/,
  );
});

test("the window lifts the marks with a passkey bound to the newest mark shown", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const server = createServer(
    await createWebHandler(
      box.dir,
      { host: "hub.test", owner: "owner", httpsPort: 443, port: 0, notify: { ntfy: null } },
      { env: box.env, outdir: join(box.root, "web") },
    ),
  );
  const auth = new SoftAuthenticator("hub.test", "https://hub.test");
  const token = createEnrollToken(box.dir);
  const enrollment = await webJson(server, "/api/enroll/options", { token });
  await webJson(server, "/api/enroll", { token, credential: auth.register(enrollment.challenge) });
  created(box.dir);
  const first = readOutside(box.dir, 1);
  const path = "/api/p/demo/threads/" + thread + "/taint-clear";
  const before = readEvents(box.dir, "demo").length;

  // The tailnet login alone records nothing.
  await assert.rejects(webJson(server, path, { reason: "確認" }), /credential|passkey|challenge/i);
  await assert.rejects(
    webJson(server, path + "-challenge", { through: first.seq, reason: "" }),
    /1〜500 字/,
  );
  // The page must name the mark it showed.
  await assert.rejects(
    webJson(server, path + "-challenge", { through: first.seq - 1, reason: "確認" }),
    /印が変わりました/,
  );
  // A challenge for another thread does not lift this one.
  const other = "t-87654321";
  append(box.dir, "demo", { kind: "thread.created", origin: "human", thread: other });
  const otherMark = append(box.dir, "demo", {
    kind: "turn.finished",
    origin: "hub",
    thread: other,
    casmId: "c-2",
    turn: 1,
    tainted: true,
    taintSource: "direct",
  });
  const foreign = await webJson(server, "/api/p/demo/threads/" + other + "/taint-clear-challenge", {
    through: otherMark.seq,
    reason: "確認",
  });
  await assert.rejects(
    webJson(server, path, { credential: auth.assert(foreign.challenge) }),
    /another thread/,
  );

  // A mark arriving between the challenge and the passkey refuses the clearance.
  const stale = await webJson(server, path + "-challenge", { through: first.seq, reason: "確認" });
  const second = readOutside(box.dir, 2);
  await assert.rejects(
    webJson(server, path, { credential: auth.assert(stale.challenge) }),
    /印が変わりました/,
  );
  // The other thread's creation and mark, and this thread's second read.
  assert.equal(readEvents(box.dir, "demo").length, before + 3);
  assert.equal(view(box.dir).directTainted, true);

  // The signed reason is recorded; a reason in the answer body is ignored.
  const { challenge } = await webJson(server, path + "-challenge", {
    through: second.seq,
    reason: "差分を確認した",
  });
  const done = await webJson(server, path, {
    reason: "差し替え",
    credential: auth.assert(challenge),
  });
  const event = readEvents(box.dir, "demo").find((e) => e.seq === done.seq)!;
  assert.equal(event.kind, "taint.cleared");
  assert.equal(event.origin, "human");
  assert.equal(event.assurance, "passkey");
  assert.equal(event.by, "owner");
  assert.equal(event.reason, "差分を確認した");
  assert.equal(event.through, second.seq);
  assert.equal(done.through, second.seq);
  assert.equal(readConfig(box.dir, "demo").projectId !== undefined, true);
  await assert.rejects(webJson(server, path, { credential: auth.assert(challenge) }), /not live/);
  const lifted = view(box.dir);
  assert.equal(lifted.directTainted, false);
  assert.equal(lifted.tainted, false);

  // The conversation shows the person's clearance with its reason.
  const timeline = threadTimeline({ view: lifted, events: readEvents(box.dir, "demo") }, true);
  assert.match(
    JSON.stringify(timeline.items),
    /本人が外部参照の印を取り消しました.*差分を確認した/,
  );
});

test("a comparison recorded as external before the clearance is compared again", () => {
  const at = "2026-12-16T09:00:00.000Z";
  const recorded = (seq: number, reason: string) => ({
    v: 1,
    seq,
    at,
    kind: "delivery.resolution",
    origin: "hub" as const,
    thread,
    head: "a".repeat(40),
    resolution: { reason },
  });
  const cleared = (seq: number, origin: "human" | "agent" = "human") => ({
    v: 1,
    seq,
    at,
    kind: "taint.cleared",
    origin,
    thread,
    through: seq - 1,
  });
  const external = recorded(10, "external");
  assert.equal(staleResolution([external], external), false);
  assert.equal(staleResolution([external, cleared(11)], external), true);
  // Only the person's record counts, and only after the comparison.
  assert.equal(staleResolution([external, cleared(11, "agent")], external), false);
  assert.equal(staleResolution([cleared(9), external], external), false);
  // Other verdicts do not rest on the marks and stay.
  const same = recorded(10, "same");
  assert.equal(staleResolution([same, cleared(11)], same), false);
});
