import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { append } from "../src/project/store.ts";
import { findRecord, readRecord } from "../src/state.ts";
import { check } from "../src/project/protocol.ts";
import { decideDiscard, resumeDiscards } from "../src/project/discard.ts";
import { ingestLive } from "../src/project/ingest.ts";
import { recordHold } from "../src/project/hold.ts";
import { recordClose } from "../src/project/human.ts";
import { sweep } from "../src/project/hub.ts";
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

function propose(w: Awaited<ReturnType<typeof fixture>>) {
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
    "@casm " + JSON.stringify({ ...proposal, thread: w.thread }),
    false,
    { bytes: 0, lines: 0 },
    new Map(),
  );
  const item = w.events().at(-1)!;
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
