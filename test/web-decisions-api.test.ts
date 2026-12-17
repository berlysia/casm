import assert from "node:assert/strict";
import { Socket } from "node:net";
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { test } from "node:test";
import { join } from "node:path";
import {
  append,
  initProject,
  policyOf,
  readConfig,
  readEvents,
  setPolicy,
  setVerify,
} from "../src/project/store.ts";
import { createEnrollToken } from "../src/project/web/credentials.ts";
import { coordinatorTimeline } from "../src/project/web/client/model/timeline.ts";
import { createWebHandler } from "../src/project/web/server.ts";
import { ingestLive } from "../src/project/ingest.ts";
import { deliverySummary } from "../src/project/coordinator.ts";
import { readRecord, saveRecord, findRecord } from "../src/state.ts";
import { parentRecord } from "./helpers.ts";
import { fixture } from "./project-delivery-fixture.ts";
import { projectBox, webJson } from "./project-helpers.ts";
import { SoftAuthenticator } from "./soft-authenticator.ts";

test("decision rows, summary, signed policy scope and replay", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  initProject(box.dir, { name: "another", repo: box.repo });
  const server = createServer(
    await createWebHandler(
      box.dir,
      {
        host: "hub.test",
        owner: "owner",
        httpsPort: 443,
        port: 0,
        notify: { ntfy: null },
      },
      { env: box.env, outdir: join(box.root, "web") },
    ),
  );
  const base = "/api/p/demo/";
  const ask = append(box.dir, "demo", {
    kind: "ask",
    origin: "hub",
    thread: "coord",
    question: "開始しますか",
    options: [{ label: "開始", consequence: "起票" }],
  });
  const result = await webJson(server, base + "decisions");
  assert.deepEqual(result.counts, { ask: 1, delivery: 0, stop: 0, total: 1, rechecking: 0 });
  assert.equal(result.items[0].card.card, "c-" + ask.seq);
  assert.deepEqual(await webJson(server, base + "decisions/summary"), {
    counts: result.counts,
    cursor: ask.seq,
  });
  append(box.dir, "demo", {
    kind: "card.answered",
    origin: "human",
    thread: "coord",
    card: "c-" + ask.seq,
    label: "開始",
    option: 1,
  });
  assert.equal((await webJson(server, base + "decisions")).counts.total, 0);

  const initial = await webJson(server, base + "policy");
  assert.equal(initial.coordinatorTurns, 10);
  const policy = {
    ...initial,
    delivery: { mode: "auto", route: "direct" },
    coordinatorTurns: 25,
  };
  await assert.rejects(webJson(server, base + "policy", policy), /passkey/);
  await assert.rejects(
    webJson(server, base + "policy-challenge", { ...policy, autonomousSpawnLimit: 0 }),
    /autonomousSpawnLimit/,
  );
  for (const coordinatorTurns of [0, -1, 1.5, "25", null, 2 ** 53])
    await assert.rejects(
      webJson(server, base + "policy-challenge", { ...policy, coordinatorTurns }),
      /coordinatorTurns/,
    );
  assert.deepEqual(await webJson(server, base + "policy"), initial);
  const auth = new SoftAuthenticator("hub.test", "https://hub.test");
  const token = createEnrollToken(box.dir);
  const enrollment = await webJson(server, "/api/enroll/options", { token });
  await webJson(server, "/api/enroll", { token, credential: auth.register(enrollment.challenge) });
  const thread = "t-12345678";
  append(box.dir, "demo", { kind: "thread.created", origin: "human", thread, mode: "worktree" });
  const path = base + "threads/" + thread + "/hold";
  const setHold = async (reason?: string) => {
    const { challenge } = await webJson(server, path + "-challenge", { hold: true, reason });
    return webJson(server, path, { hold: true, credential: auth.assert(challenge) });
  };
  // The tailnet login alone cannot set a hold: a same-host worker reaching the page through
  // Tailscale Serve passes those checks.
  const before = readEvents(box.dir, "demo").length;
  await assert.rejects(webJson(server, path, { hold: true, reason: "画像" }), /passkey/i);
  // A challenge for another thread, or a release challenge, does not set this hold.
  append(box.dir, "demo", {
    kind: "thread.created",
    origin: "human",
    thread: "t-87654321",
    mode: "worktree",
  });
  const other = await webJson(server, base + "threads/t-87654321/hold-challenge", { hold: true });
  await assert.rejects(
    webJson(server, path, { hold: true, credential: auth.assert(other.challenge) }),
    /another thread/,
  );
  await assert.rejects(
    webJson(server, path + "-challenge", { hold: true, reason: "" }),
    /1〜500 字/,
  );
  assert.equal(readEvents(box.dir, "demo").length, before + 1);
  // The signed reason is recorded; a reason in the answer body is ignored.
  const { challenge: signedSet } = await webJson(server, path + "-challenge", {
    hold: true,
    reason: "画像",
  });
  const held = await webJson(server, path, {
    hold: true,
    reason: "差し替え",
    credential: auth.assert(signedSet),
  });
  const heldEvent = readEvents(box.dir, "demo").find((e) => e.seq === held.seq)!;
  assert.equal(heldEvent.reason, "画像");
  assert.equal(heldEvent.assurance, "passkey");
  assert.equal(heldEvent.by, "owner");
  await assert.rejects(
    webJson(server, path, { hold: true, credential: auth.assert(signedSet) }),
    /not live/,
  );
  await assert.rejects(webJson(server, path, { hold: false }), /credential|passkey|challenge/i);
  const release = await webJson(server, path + "-challenge", { seq: held.seq });
  await setHold("再確認");
  await assert.rejects(
    webJson(server, path, { hold: false, credential: auth.assert(release.challenge) }),
    /指定が変わりました/,
  );
  const seq = readEvents(box.dir, "demo").at(-1)!.seq;
  const fresh = await webJson(server, path + "-challenge", { seq });
  await webJson(server, path, { hold: false, credential: auth.assert(fresh.challenge) });
  assert.equal(readEvents(box.dir, "demo").at(-1)?.hold, false);
  const stale = await webJson(server, base + "policy-challenge", initial);
  const { challenge } = await webJson(server, base + "policy-challenge", policy);
  const body = {
    credential: auth.assert(challenge),
    spawnPolicy: "manual",
    delivery: { mode: "manual", route: "pr" },
    coordinatorTurns: 99,
  };
  await assert.rejects(webJson(server, "/api/p/another/policy", body), /another project/);
  assert.deepEqual(await webJson(server, base + "policy", body), policy);
  await assert.rejects(webJson(server, base + "policy", body), /not live/);
  await assert.rejects(
    webJson(server, base + "policy", { credential: auth.assert(stale.challenge) }),
    /設定が変わりました/,
  );
  const changes = () => readEvents(box.dir, "demo").filter((e) => e.kind === "policy.changed");
  assert.equal(changes().length, 1);
  assert.equal(changes()[0]!.assurance, "passkey");
  assert.equal(changes()[0]!.by, "owner");
  assert.deepEqual(changes()[0]!.policy, policy);
  assert.deepEqual(await webJson(server, base + "policy"), policy);
  assert.deepEqual(readConfig(box.dir, "demo").autonomy, {
    coordinatorTurns: 25,
    threadSendsPerDay: 20,
  });

  // A client that does not know or did not touch the limit keeps it.
  const { coordinatorTurns: _, ...older } = policy;
  const kept = await webJson(server, base + "policy-challenge", {
    ...older,
    autonomousSpawnLimit: 3,
  });
  assert.deepEqual(
    await webJson(server, base + "policy", { credential: auth.assert(kept.challenge) }),
    { ...policy, autonomousSpawnLimit: 3 },
  );
});

test("project SSE invalidates the decision and policy reads", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const handler = await createWebHandler(
    box.dir,
    {
      host: "hub.test",
      owner: "owner",
      httpsPort: 443,
      port: 0,
      notify: { ntfy: null },
    },
    { outdir: join(box.root, "web") },
  );
  const req = new IncomingMessage(new Socket());
  req.url = "/api/p/demo/events";
  req.headers = { host: "hub.test", "tailscale-user-login": "owner" };
  const res = new ServerResponse(req);
  const writes = t.mock.method(res, "write", () => true);
  t.mock.timers.enable({ apis: ["setInterval"] });
  handler(req, res);
  try {
    append(box.dir, "demo", {
      kind: "ask",
      origin: "hub",
      thread: "coord",
      question: "確認",
      options: [],
    });
    t.mock.timers.tick(1000);
    const c = readConfig(box.dir, "demo");
    setPolicy(
      box.dir,
      "demo",
      { ...policyOf(c), delivery: { mode: "auto" } },
      { assurance: "tty" },
      { ...c, policyRevision: 0 },
    );
    t.mock.timers.tick(1000);
    assert.equal(
      writes.mock.calls.filter((call) => String(call.arguments[0]).startsWith("event: changed"))
        .length,
      2,
    );
  } finally {
    res.emit("close");
  }
});

test("manual delivery is visible from coordinator review until the signed plan is accepted", async (t) => {
  const w = await fixture(t);
  const server = createServer(
    await createWebHandler(
      w.dir,
      {
        host: "hub.test",
        owner: "owner",
        httpsPort: 443,
        port: 0,
        notify: { ntfy: null },
      },
      { env: w.env, outdir: join(w.root, "web") },
    ),
  );
  const path = "/api/p/demo/decisions";
  async function jumps() {
    const inbox = await webJson(server, "/api/p/demo/inbox");
    const coord = inbox.threads.find((v: { thread: string }) => v.thread === "coord");
    return coordinatorTimeline(inbox, { view: coord, events: [] }).waitingDeliveries;
  }
  async function automation() {
    const inbox = await webJson(server, "/api/p/demo/inbox");
    return inbox.threads.find((v: { thread: string }) => v.thread === w.thread).delivery.automation;
  }
  // What the inbox and the thread list say about the delivery, which must agree.
  async function shown() {
    const inbox = await webJson(server, "/api/p/demo/inbox");
    const { auto, label } = inbox.threads.find(
      (v: { thread: string }) => v.thread === w.thread,
    ).delivery;
    const listed = (await webJson(server, "/api/p/demo/threads")).find(
      (v: { thread: string }) => v.thread === w.thread,
    ).delivery;
    assert.deepEqual({ auto: listed.auto, label: listed.label }, { auto, label });
    return { auto, label };
  }
  async function recheck(): Promise<string | undefined> {
    const inbox = await webJson(server, "/api/p/demo/inbox");
    return inbox.threads.find((v: { thread: string }) => v.thread === w.thread).delivery.recheck;
  }
  assert.deepEqual(await automation(), { state: "manual" });
  assert.equal((await shown()).auto, undefined);
  const coord = findRecord(w.dir, parentRecord(w.dir, null))!;
  coord.project = { name: "demo", role: "coordinator", thread: "coord" };
  append(w.dir, "demo", {
    kind: "thread.created",
    thread: "coord",
    origin: "hub",
    casmId: coord.casmId,
  });
  const checks = "報告・テスト通過・棚の画面を確認。衝突なし";
  const review = (head: string) =>
    ingestLive(
      w.dir,
      coord,
      "@casm " + JSON.stringify({ kind: "thread.reviewed", thread: w.thread, head, checks }),
      false,
      { bytes: 0, lines: 0 },
      new Map(),
    );
  const head = w.tree.head;
  assert.ok(deliverySummary(w.dir, "demo").includes(head));
  assert.equal(review("0".repeat(40)), true);
  assert.equal(w.events().at(-1)?.reason, "stale review head");
  assert.equal((await webJson(server, path)).counts.delivery, 0);
  assert.equal((await webJson(server, path + "/summary")).counts.delivery, 0);
  assert.equal(review(head), true);
  const recorded = w.events().at(-1)!;
  assert.equal(recorded.kind, "thread.reviewed");
  const detail = await webJson(server, "/api/p/demo/threads/" + w.thread);
  assert.equal(detail.events.at(-1).kind, "thread.reviewed");
  assert.deepEqual(detail.view.delivery.review, { at: recorded.at, head, checks });
  const queue = await webJson(server, path);
  assert.deepEqual(queue.items[0].review, detail.view.delivery.review);
  assert.equal(queue.items[0].images, undefined);
  // The card shows the thread's shelf images, the latest check first, and no documents.
  for (const [name, origin] of [
    ["before.png", "agent"],
    ["notes.md", "agent"],
    ["verify-90.png", "hub"],
  ] as const)
    append(w.dir, "demo", {
      kind: "file.put",
      origin,
      thread: w.thread,
      path: w.thread + "/" + name,
      ...(origin === "agent" && { tainted: false }),
    });
  assert.deepEqual((await webJson(server, path)).items[0].images, [
    w.thread + "/verify-90.png",
    w.thread + "/before.png",
  ]);
  const changed = readRecord(w.dir, w.casmId);
  changed.worktree!.head = "b".repeat(40);
  saveRecord(w.dir, changed);
  const moved = await webJson(server, path);
  assert.equal(moved.counts.delivery, 0);
  // The approval stays in its place, out of the counts, with why it cannot be given now.
  assert.equal(moved.counts.rechecking, 1);
  assert.equal(moved.items[0].id, "delivery:" + w.thread);
  assert.match(moved.items[0].recheck, /調整役が確認中です/);
  assert.equal(await recheck(), moved.items[0].recheck);
  assert.match(w.view().delivery!.label, /再確認待ち/);
  assert.equal(w.view().delivery!.review, undefined);
  changed.worktree!.head = head;
  saveRecord(w.dir, changed);
  assert.equal(queue.counts.delivery, 1);
  assert.equal(queue.items[0].id, "delivery:" + w.thread);
  const config = readConfig(w.dir, "demo");
  setPolicy(
    w.dir,
    "demo",
    { ...policyOf(config), delivery: { mode: "auto" } },
    { assurance: "tty" },
    { ...config, policyRevision: config.policyRevision ?? 0 },
  );
  assert.deepEqual(await automation(), { state: "waiting" });
  assert.deepEqual(await shown(), {
    auto: "取り込みの順番待ち",
    label: "自動取り込み待ち（取り込みの順番待ち）",
  });
  // The hub takes this one in by itself: neither the list nor the conversation shows a recheck.
  const moveHead = (to: string) => {
    const record = readRecord(w.dir, w.casmId);
    record.worktree!.head = to;
    saveRecord(w.dir, record);
  };
  moveHead("b".repeat(40));
  assert.equal((await webJson(server, path)).items.length, 0);
  assert.equal(await recheck(), undefined);
  moveHead(head);
  const image = "UI 変更のラスタ画像がスレッドの棚にありません";
  append(w.dir, "demo", { kind: "delivery.gate", origin: "hub", thread: w.thread, reason: image });
  assert.equal((await webJson(server, path)).items[0].reason, image);
  assert.deepEqual(await jumps(), [w.thread]);
  // Without screenshots in the check, the missing picture is the person's to judge.
  assert.equal((await shown()).auto, undefined);
  setVerify(w.dir, "demo", { command: ["true"], screenshot: true });
  const jumpsByWait: string[][] = [];
  const waits: unknown[] = [];
  for (const reason of [image, "最新コミットの verify が通過していません"]) {
    if (reason !== image) {
      append(w.dir, "demo", { kind: "delivery.gate", origin: "hub", thread: w.thread, reason });
      const started = append(w.dir, "demo", {
        kind: "verify.started",
        origin: "hub",
        about: w.thread,
        commit: head,
        commandKey: JSON.stringify({ command: ["true"], screenshot: true }),
      });
      append(w.dir, "demo", {
        kind: "verify.finished",
        origin: "hub",
        about: w.thread,
        started: started.seq,
        ok: true,
      });
      append(w.dir, "demo", {
        kind: "file.put",
        origin: "hub",
        thread: w.thread,
        started: started.seq,
        path: w.thread + "/verify-passed.png",
      });
    }
    jumpsByWait.push(await jumps());
    waits.push((await shown()).auto);
    const hidden = await webJson(server, path);
    assert.deepEqual(hidden.items, []);
    assert.equal(hidden.preparing, undefined);
    assert.deepEqual((await webJson(server, path + "/summary")).counts, hidden.counts);
    assert.equal(hidden.counts.total, 0);
    moveHead("b".repeat(40));
    assert.equal((await webJson(server, path)).counts.rechecking, 0);
    assert.equal(await recheck(), undefined);
    waits.push((await shown()).auto);
    moveHead(head);
  }
  assert.deepEqual(jumpsByWait, [[], []], "撮影待ちと検査通過後の古い理由は承認への移動先に含めない");
  // The same decision list names what the automatic delivery waits for.
  // The stale reason outlives the passed check; only the hub's next pass is left.
  // A head the coordinator has not checked is back with it, not the hub (再確認待ち).
  assert.deepEqual(waits, ["撮影待ち", undefined, "取り込みの順番待ち", undefined]);
  setVerify(w.dir, "demo", undefined);
  const reason = "保護パスに変更があります";
  append(w.dir, "demo", { kind: "delivery.gate", origin: "hub", thread: w.thread, reason });
  assert.deepEqual(await automation(), { state: "excluded", reason });
  assert.deepEqual(await jumps(), [w.thread]);
  assert.deepEqual(await shown(), { auto: undefined, label: "未納品（承認待ち）" });
  // A protected path leaves the approval to the person, so both show the recheck again.
  moveHead("b".repeat(40));
  assert.equal((await webJson(server, path)).counts.rechecking, 1);
  assert.match((await recheck()) ?? "", /調整役が確認中です/);
  moveHead(head);
  assert.equal((await webJson(server, path)).items[0].reason, reason);
  const plan = w.plan();
  w.approve(plan.id);
  assert.deepEqual(await automation(), { state: "approved" });
  assert.equal((await webJson(server, path)).counts.total, 0);
});

test("coordinator can request hold at creation and later, but cannot release it", async (t) => {
  const { processRequests } = await import("../src/project/coordinator.ts");
  const { threadView } = await import("../src/project/thread.ts");
  const box = projectBox({}, { agents: ["codex"] });
  t.after(box.cleanup);
  const coord = findRecord(box.dir, parentRecord(box.dir, null))!;
  coord.project = { name: "demo", role: "coordinator", thread: "coord" };
  const add = (fields: object) =>
    append(box.dir, "demo", { kind: "thread.created", origin: "hub", ...fields });
  add({ thread: "coord", casmId: coord.casmId });
  const thread = "t-12345678";
  add({ thread, awaitingBase: true });
  const send = (fields: object) =>
    ingestLive(box.dir, coord, "@casm " + JSON.stringify(fields), false, { bytes: 0, lines: 0 }, new Map());
  assert.ok(send({ kind: "thread.hold", thread, reason: "既存" }));
  assert.equal(threadView(box.dir, "demo", thread).deliveryHold?.reason, "既存");
  assert.ok(send({ kind: "thread.hold", thread, hold: false }));
  assert.equal(readEvents(box.dir, "demo").at(-1)?.kind, "protocol.rejected");
  assert.equal(threadView(box.dir, "demo", thread).deliveryHold?.reason, "既存");
  assert.ok(
    send({
      kind: "thread.new",
      work: "impl",
      routeReason: "テスト",
      title: "新規",
      brief: "作業",
      agent: "codex",
      mode: "read-only",
      after: [thread],
      hold: true,
      holdReason: "起票時",
    }),
  );
  assert.equal(await processRequests(box.dir, box.env, "demo", readConfig(box.dir, "demo")), 1);
  const events = readEvents(box.dir, "demo");
  const created = events.findLast((e) => e.kind === "thread.created")!;
  assert.equal(events.find((e) => e.seq === created.seq + 1)?.kind, "delivery.hold");
  assert.equal(threadView(box.dir, "demo", created.thread!).deliveryHold?.reason, "起票時");
});
