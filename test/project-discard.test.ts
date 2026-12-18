import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { append, projectPath, readConfig } from "../src/project/store.ts";
import { findRecord, readRecord, saveRecord } from "../src/state.ts";
import { check } from "../src/project/protocol.ts";
import { decideDiscard, resumeDiscards } from "../src/project/discard.ts";
import { ingestLive } from "../src/project/ingest.ts";
import { recordHold } from "../src/project/hold.ts";
import { recordClose, recordTarget } from "../src/project/human.ts";
import { approveDelivery } from "../src/project/delivery.ts";
import { deliveryCandidate, sweep } from "../src/project/hub.ts";
import { filesOf, listShelf } from "../src/project/files.ts";
import { createWebHandler } from "../src/project/web/server.ts";
import { createEnrollToken } from "../src/project/web/credentials.ts";
import { SoftAuthenticator } from "./soft-authenticator.ts";
import { git, parentRecord } from "./helpers.ts";
import { fixture } from "./project-delivery-fixture.ts";
import { webJson } from "./project-helpers.ts";

const proposal = { kind: "thread.proposeClose", thread: "t-12345678", reason: "検討用の変更です" };
test("only the coordinator may propose with a nonblank reason", () => {
  assert.equal(typeof check(proposal, "coordinator"), "object");
  assert.equal(typeof check(proposal, "thread"), "string");
  assert.equal(typeof check({ ...proposal, reason: " " }, "coordinator"), "string");
  assert.equal(typeof check({ ...proposal, reason: undefined }, "coordinator"), "string");
});

type Workspace = Awaited<ReturnType<typeof fixture>>;

function coordinatorCommand(w: Workspace, kind: "thread.proposeClose" | "thread.close") {
  const coord = findRecord(w.dir, parentRecord(w.dir, null))!;
  coord.project = { name: "demo", role: "coordinator", thread: "coord" };
  append(w.dir, "demo", {
    kind: "thread.created",
    origin: "hub",
    thread: "coord",
    casmId: coord.casmId,
  });
  ingestLive(
    w.dir,
    coord,
    "@casm " + JSON.stringify({ ...proposal, kind, thread: w.thread }),
    false,
    { bytes: 0, lines: 0 },
    new Map(),
  );
  return w.events().at(-1)!;
}

function propose(w: Workspace) {
  const item = coordinatorCommand(w, "thread.proposeClose");
  assert.equal(item.kind, "discard.proposed", JSON.stringify(item));
  assert.ok(w.view().deliveryHold);
  return item.seq;
}

test("reject without signing, then bind passkey to a new proposal and delete both refs, keeping shelf", async (t) => {
  const w = await fixture(t, '@casm {"kind":"file.put","path":"note.txt","from":"out.txt"}\n');
  git(w.repo, "push", "origin", w.tree.branch);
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
  const base = "/api/p/demo/threads/" + w.thread + "/discard";
  const auth = new SoftAuthenticator("hub.test", "https://hub.test");
  const token = createEnrollToken(w.dir);
  const enrollment = await webJson(server, "/api/enroll/options", { token });
  await webJson(server, "/api/enroll", { token, credential: auth.register(enrollment.challenge) });
  const first = propose(w);
  const list = await webJson(server, "/api/p/demo/decisions");
  assert.equal(list.counts.discard, 1);
  assert.equal(list.items[0].head, w.tree.head);
  assert.equal(list.items[0].proposal, first);
  assert.throws(
    () => recordClose(w.dir, "demo", w.thread, "discarded", { assurance: "tty" }),
    /閉じる案/,
  );
  await assert.rejects(webJson(server, base, {}), /passkey/);
  const old = await webJson(server, base + "-challenge", { proposal: first });
  await webJson(server, base + "-reject", { proposal: first });
  assert.ok(w.view().deliveryHold);
  assert.ok(existsSync(w.tree.path));
  const next = propose(w);
  await assert.rejects(webJson(server, base, { credential: auth.assert(old.challenge) }));
  const signed = await webJson(server, base + "-challenge", { proposal: next });
  await webJson(server, base, { credential: auth.assert(signed.challenge) });
  assert.ok(existsSync(w.tree.path));
  await sweep(w.dir, w.env, "demo", { once: true, maxConcurrent: 0 });
  const closed = w.events().find((e) => e.thread === w.thread && e.kind === "thread.closed");
  assert.equal(closed?.verdict, "discarded");
  assert.equal(closed?.head, w.tree.head);
  assert.deepEqual(listShelf(w.dir, "demo"), [w.thread + "/note.txt"]);
  assert.equal(w.remote(), "");
  assert.equal(git(w.repo, "branch", "--list", w.tree.branch), "");
  assert.ok(!existsSync(w.tree.path));
  assert.ok(readRecord(w.dir, w.casmId).worktree?.removed);
  assert.deepEqual(filesOf(w.events(), w.thread), [w.thread + "/note.txt"]);
});

for (const change of ["local", "remote", "dirty", "unreachable"]) {
  test("stop before deletion on changed " + change, async (t) => {
    const w = await fixture(t);
    git(w.repo, "push", "origin", w.tree.branch);
    const id = propose(w);
    decideDiscard(w.dir, "demo", w.thread, id, true, { assurance: "passkey" }, w.env, w.remote());
    if (change === "local") git(w.tree.path, "commit", "--allow-empty", "-m", "later");
    if (change === "remote")
      git(w.other, "push", "--force", "origin", "HEAD:refs/heads/" + w.tree.branch);
    if (change === "unreachable")
      git(w.repo, "remote", "set-url", "origin", join(w.root, "missing.git"));
    if (change === "dirty") writeFileSync(join(w.tree.path, "later"), "unsaved");
    resumeDiscards(w.dir, "demo", w.env);
    assert.equal(w.events().at(-1)?.kind, "discard.stopped");
    assert.ok(git(w.other, "ls-remote", "--refs", "origin", "refs/heads/" + w.tree.branch));
    assert.ok(existsSync(w.tree.path));
    assert.ok(w.view().deliveryHold);
  });
}

test("a pending proposal blocks delivery and hold release; refusal preserves the prior hold", async (t) => {
  const w = await fixture(t, '@casm {"kind":"hold.request","reason":"先に確認"}\n');
  const old = w.view().deliveryHold;
  assert.ok(old);
  const id = propose(w);
  assert.throws(w.plan, /閉じる案/);
  assert.throws(
    () => recordHold(w.dir, "demo", w.thread, false, "", { assurance: "tty" }),
    /閉じる案/,
  );
  assert.throws(
    () => decideDiscard(w.dir, "demo", w.thread, id, true, { assurance: "tailnet" }),
    /passkey/,
  );
  git(w.repo, "push", "origin", w.tree.branch);
  assert.throws(
    () => decideDiscard(w.dir, "demo", w.thread, id, true, { assurance: "passkey" }, w.env, ""),
    /リモート/,
  );
  decideDiscard(w.dir, "demo", w.thread, id, false, { assurance: "tailnet" });
  assert.deepEqual(w.view().deliveryHold, old);
  recordClose(w.dir, "demo", w.thread, "discarded", { assurance: "tty" });
  resumeDiscards(w.dir, "demo", w.env);
  assert.ok(w.remote());
  assert.ok(existsSync(w.tree.path));
});

test("a local-only work branch can close, and no later sweep repeats deletion", async (t) => {
  const w = await fixture(t);
  const id = propose(w);
  decideDiscard(w.dir, "demo", w.thread, id, true, { assurance: "passkey" }, w.env, "");
  resumeDiscards(w.dir, "demo", w.env);
  assert.equal(w.events().at(-1)?.verdict, "discarded");
  git(w.repo, "branch", w.tree.branch, w.tree.head);
  resumeDiscards(w.dir, "demo", w.env);
  assert.ok(git(w.repo, "branch", "--list", w.tree.branch));
});

test("reject a new head even when the record and worktree agree", async (t) => {
  const w = await fixture(t);
  const id = propose(w);
  git(w.tree.path, "commit", "--allow-empty", "-m", "later");
  const record = readRecord(w.dir, w.casmId);
  record.worktree!.head = git(w.tree.path, "rev-parse", "HEAD");
  saveRecord(w.dir, record);
  assert.throws(
    () => decideDiscard(w.dir, "demo", w.thread, id, true, { assurance: "passkey" }, w.env, ""),
    /閉じる案の対象が変わりました/,
  );
});

test("stop before deletion when the approval names a different head", async (t) => {
  const w = await fixture(t);
  const id = propose(w);
  assert.notEqual(w.local, w.tree.head);
  append(w.dir, "demo", {
    kind: "discard.approved",
    origin: "human",
    assurance: "passkey",
    thread: w.thread,
    proposal: id,
    head: w.local,
    remote: "",
  });
  resumeDiscards(w.dir, "demo", w.env);
  assert.equal(w.events().at(-1)?.kind, "discard.stopped");
  assert.ok(existsSync(w.tree.path));
  assert.equal(git(w.repo, "rev-parse", w.tree.branch), w.tree.head);
});

for (const name of ["origin", "upstream"]) {
  test("reject a remote added after a local-only proposal: " + name, async (t) => {
    const w = await fixture(t);
    git(w.repo, "remote", "remove", "origin");
    const id = propose(w);
    git(w.repo, "remote", "add", name, w.bare);
    assert.throws(
      () => decideDiscard(w.dir, "demo", w.thread, id, true, { assurance: "passkey" }, w.env, ""),
      /リモートの接続先/,
    );
  });
}

test("reject the work branch when it becomes the origin default", async (t) => {
  const w = await fixture(t);
  git(w.repo, "push", "origin", w.tree.branch);
  const id = propose(w);
  git(w.repo, "--git-dir", w.bare, "symbolic-ref", "HEAD", "refs/heads/" + w.tree.branch);
  const remote = w.remote();
  assert.throws(
    () => decideDiscard(w.dir, "demo", w.thread, id, true, { assurance: "passkey" }, w.env, remote),
    /リモートの既定ブランチ/,
  );
});

test("pending discard blocks delivery approval before rebuilding the plan", async (t) => {
  const w = await fixture(t);
  const plan = w.plan();
  propose(w);
  // deliveryPlan copies the environment before its own identical pending check.
  const env = {
    ...w.env,
    get GIT_NO_REPLACE_OBJECTS(): string {
      return assert.fail("deliveryPlan should not run during discard review");
    },
  };
  assert.throws(
    () => approveDelivery(w.dir, "demo", w.thread, plan, { assurance: "tty" }, env),
    /閉じる案を確認中/,
  );
});

test("pending discard excludes a delivery candidate and prevents preparation", async (t) => {
  const w = await fixture(t);
  const config = readConfig(w.dir, "demo");
  append(w.dir, "demo", {
    kind: "delivery.prepare",
    origin: "hub",
    thread: w.thread,
    waiting: true,
    reason: "SSH 待ち",
  });
  assert.equal(deliveryCandidate(w.view(), w.events(), config), true);
  const id = propose(w);
  assert.equal(deliveryCandidate(w.view(), w.events(), config), false);
  await sweep(w.dir, w.env, "demo", { once: true, maxConcurrent: 0 });
  assert.ok(!w.events().some((e) => e.seq > id && e.kind === "delivery.prepare"));
});

test("pending discard prevents verification during a sweep", async (t) => {
  const w = await fixture(t);
  writeFileSync(
    join(projectPath(w.dir, "demo"), "project.json"),
    JSON.stringify({ ...readConfig(w.dir, "demo"), verify: { command: [process.execPath, "-v"] } }),
  );
  propose(w);
  await sweep(w.dir, w.env, "demo", { once: true, maxConcurrent: 0 });
  assert.ok(!w.events().some((e) => e.kind === "verify.started" && e.about === w.thread));
});

test("pending discard defers the review report until rejection", async (t) => {
  const w = await fixture(t);
  const id = propose(w);
  const reported = () => w.events().some((e) => e.kind === "report" && e.about === w.thread);
  await sweep(w.dir, w.env, "demo", { once: true, maxConcurrent: 0 });
  assert.equal(reported(), false);
  decideDiscard(w.dir, "demo", w.thread, id, false, { assurance: "tailnet" });
  await sweep(w.dir, w.env, "demo", { once: true, maxConcurrent: 0 });
  assert.equal(reported(), true);
});

test("pending discard rejects coordinator thread.close at ingest", async (t) => {
  const w = await fixture(t);
  propose(w);
  const result = coordinatorCommand(w, "thread.close");
  assert.equal(result.kind, "protocol.rejected");
  assert.match(String(result.reason), /閉じる案を確認中/);
});

test("pending discard blocks a change of delivery target", async (t) => {
  const w = await fixture(t);
  propose(w);
  assert.throws(
    () => recordTarget(w.dir, "demo", w.thread, "old", { assurance: "tty" }),
    /閉じる案を確認中/,
  );
});
