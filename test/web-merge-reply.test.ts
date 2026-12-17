import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { Socket } from "node:net";
import { test } from "node:test";
import { append, readEvents } from "../src/project/store.ts";
import { createEnrollToken } from "../src/project/web/credentials.ts";
import { createWebHandler } from "../src/project/web/server.ts";
import { requireRecord } from "../src/run.ts";
import { processStart, saveRecord } from "../src/state.ts";
import { git, parentRecord } from "./helpers.ts";
import { projectBox } from "./project-helpers.ts";
import { SoftAuthenticator } from "./soft-authenticator.ts";

async function fixture() {
  const box = projectBox();
  const host = "test.tail0000.ts.net",
    owner = "owner@example.org",
    origin = "https://" + host;
  const handler = await createWebHandler(box.dir, {
    owner,
    host,
    httpsPort: 443,
    port: 0,
    notify: { ntfy: null },
  });
  const call = (url: string, body?: object, login = owner) =>
    new Promise<{ status: number; json: Record<string, any> }>((resolve) => {
      const req = Object.assign(new IncomingMessage(new Socket()), {
        url,
        method: body ? "POST" : "GET",
        headers: {
          host,
          origin,
          "content-type": "application/json",
          "tailscale-user-login": login,
        },
      });
      if (body) req.push(Buffer.from(JSON.stringify(body)));
      req.push(null);
      let status = 0;
      handler(req, {
        writeHead(code: number) {
          status = code;
        },
        end(data: string) {
          resolve({ status, json: JSON.parse(data) });
        },
      } as ServerResponse);
    });
  const post = (url: string, body: object, login = owner) => call(url, body, login);
  const passkey = new SoftAuthenticator(host, origin);
  const enroll = async () => {
    const token = createEnrollToken(box.dir);
    const { json } = await post("/api/enroll/options", { token });
    assert.equal(
      (
        await post("/api/enroll", {
          name: "test",
          token,
          credential: passkey.register(json.challenge),
        })
      ).status,
      200,
    );
  };
  git(box.repo, "config", "user.name", "Test");
  git(box.repo, "config", "user.email", "test@example.org");
  const targetRef = git(box.repo, "symbolic-ref", "HEAD");
  const base = git(box.repo, "rev-parse", "HEAD");
  const handle = parentRecord(box.dir, null);
  const record = requireRecord(box.dir, handle);
  const branch = "casm/" + record.casmId.slice(0, 8),
    path = join(box.root, "worker");
  git(box.repo, "worktree", "add", "-b", branch, path, base);
  writeFileSync(join(path, "feature"), "worker\n");
  git(path, "add", "feature");
  git(path, "commit", "-m", "feature");
  const head = git(path, "rev-parse", "HEAD");
  record.mode = "worktree";
  record.write = true;
  record.worktree = {
    repo: box.repo,
    path,
    base,
    head,
    branch,
    commits: 1,
    error: null,
    removed: false,
  };
  saveRecord(box.dir, record);
  const thread = "t-01234567";
  append(box.dir, "demo", {
    kind: "thread.created",
    origin: "human",
    thread,
    casmId: record.casmId,
    handle,
    targetRef,
    mode: "worktree",
  });
  const url = "/api/p/demo/threads/" + thread + "/";
  const challenge = async () => {
    const response = await post(url + "close-challenge", { merge: true });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    return { credential: passkey.assert(response.json.challenge) };
  };
  return { ...box, record, head, branch, targetRef, post, call, url, enroll, challenge };
}

test("passkey merge binds source OID and target, and records approval without touching the checkout", async () => {
  const w = await fixture();
  try {
    await w.enroll();
    const assertion = await w.challenge();
    git(w.repo, "branch", "release");
    assert.equal((await w.post(w.url + "target", { targetRef: "release" })).status, 200);
    assert.equal((await w.post(w.url + "close", assertion)).status, 409);
    assert.equal((await w.post(w.url + "target", { targetRef: w.targetRef })).status, 200);
    // Even a rejected approval consumes its challenge. Bind the next attempt to the restored target.
    assert.equal((await w.post(w.url + "close", assertion)).status, 400);
    const beforeMove = await w.challenge();
    writeFileSync(join(w.repo, "dirty"), "local");
    git(w.repo, "switch", "-c", "elsewhere");
    git(w.record.worktree!.path, "commit", "--allow-empty", "-m", "moved");
    assert.equal((await w.post(w.url + "close", beforeMove)).status, 409);
    git(w.record.worktree!.path, "reset", "--hard", w.head);
    const result = await w.post(w.url + "close", {
      ...(await w.challenge()),
      targetRef: "elsewhere",
    });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    const approved = readEvents(w.dir, "demo").at(-1)!;
    assert.equal(approved.seq, result.json.seq);
    const client = JSON.parse(Buffer.from(String(approved.clientDataJSON), "base64url").toString());
    assert.equal(
      Buffer.from(client.challenge, "base64url").subarray(0, 32).toString("hex"),
      result.json.planId,
    );
    assert.deepEqual(
      [approved.kind, approved.assurance, approved.verdict],
      ["delivery.approved", "passkey", "adopted"],
    );
    assert.deepEqual(approved.plan, {
      ...(approved.plan as object),
      target: "main",
      head: w.head,
      branch: w.branch,
      id: result.json.planId,
    });
    const inbox = await w.call("/api/p/demo/inbox");
    assert.equal(
      inbox.json.threads.find((v: { thread: string }) => v.thread === "t-01234567").delivery.label,
      "未納品（PR 待ち）",
    );
    const projects = await w.call("/api/projects");
    assert.ok(projects.json[0].outstanding.includes("未納品（PR 待ち）"));
    assert.equal(git(w.repo, "branch", "--show-current"), "elsewhere");
    assert.match(git(w.repo, "status", "--porcelain"), /dirty/);
    assert.equal((await w.post(w.url + "target", { targetRef: "elsewhere" })).status, 409);
  } finally {
    w.cleanup();
  }
});

test("a plan asked for during a check is marked as a wait for the window to retry", async () => {
  const w = await fixture();
  try {
    const started = append(w.dir, "demo", {
      kind: "verify.started",
      origin: "hub",
      thread: "coord",
      about: "t-01234567",
      commit: w.head,
      command: "true",
    });
    const result = await w.post(w.url + "close-challenge", { merge: true });
    assert.equal(result.status, 409);
    assert.equal(result.json.wait, "verifying");
    append(w.dir, "demo", {
      kind: "verify.finished",
      origin: "hub",
      thread: "coord",
      about: "t-01234567",
      started: started.seq,
      ok: true,
    });
    assert.equal((await w.post(w.url + "close-challenge", { merge: true })).status, 200);
  } finally {
    w.cleanup();
  }
});

test("conflicts leave the checkout clean and return the worktree to its thread", async () => {
  const w = await fixture();
  try {
    await w.enroll();
    writeFileSync(join(w.repo, "feature"), "person\n");
    git(w.repo, "add", "feature");
    git(w.repo, "commit", "-m", "conflicting change");
    const target = git(w.repo, "rev-parse", "HEAD");
    const result = await w.post(w.url + "close-challenge", { merge: true });
    assert.equal(result.status, 409);
    // The window words a refusal that clears by itself from this mark, not from the message.
    assert.equal(result.json.wait, "resolving");
    assert.match(git(w.record.worktree!.path, "ls-files", "-u"), /feature/);
    assert.equal(git(w.repo, "rev-parse", "HEAD"), target);
    assert.equal(git(w.repo, "status", "--porcelain"), "");
    assert.equal(
      readEvents(w.dir, "demo").some((e) => e.kind === "thread.closed"),
      false,
    );
  } finally {
    w.cleanup();
  }
});

test("a read-only agy worktree reports a conflict without entering resolution", async () => {
  const w = await fixture();
  try {
    await w.enroll();
    saveRecord(w.dir, { ...w.record, agent: "agy", write: false, agyReadOnlyFallback: true });
    writeFileSync(join(w.repo, "feature"), "person\n");
    git(w.repo, "add", "feature");
    git(w.repo, "commit", "-m", "conflicting change");
    const result = await w.post(w.url + "close-challenge", { merge: true });
    assert.equal(result.status, 409);
    assert.equal(result.json.wait, undefined);
    assert.match(result.json.error, /読み取り専用.*衝突/);
    const path = w.record.worktree!.path;
    assert.equal(git(path, "rev-parse", "HEAD"), w.head);
    assert.equal(git(path, "status", "--porcelain"), "");
    assert.ok(!readEvents(w.dir, "demo").some((e) => e.deliveryConflict));
  } finally {
    w.cleanup();
  }
});

test("target, unsupported merges and reply/interrupt messages are validated by the owner routes", async () => {
  const w = await fixture();
  try {
    git(w.repo, "branch", "release");
    assert.equal((await w.post(w.url + "target", { targetRef: "missing" })).status, 400);
    assert.equal((await w.post(w.url + "target", { targetRef: "release" }, "other")).status, 403);
    const updated = await w.post(w.url + "target", { targetRef: "release" });
    assert.equal(updated.json.targetRef, "refs/heads/release");
    w.record.worktree!.error = "snapshot failed";
    saveRecord(w.dir, w.record);
    assert.equal((await w.post(w.url + "close-challenge", { merge: true })).status, 400);
    w.record.worktree = null;
    w.record.mode = "read-only";
    w.record.write = false;
    saveRecord(w.dir, w.record);
    assert.equal((await w.post(w.url + "close-challenge", { merge: true })).status, 400);
    const url = "/api/p/demo/say";
    assert.equal((await w.post(url, { text: "bad", replyTo: 1000 })).status, 400);
    const seq = updated.json.seq;
    assert.equal((await w.post(w.url + "send", { text: "追記", replyTo: seq })).status, 200);
    const handle = parentRecord(w.dir, null);
    const coord = requireRecord(w.dir, handle);
    saveRecord(w.dir, {
      ...coord,
      status: "running",
      pid: process.pid,
      processStart: processStart(process.pid),
    });
    append(w.dir, "demo", {
      kind: "thread.created",
      origin: "hub",
      thread: "coord",
      role: "coordinator",
      handle,
      casmId: coord.casmId,
    });
    const result = await w.post(url, { text: "優先", interrupt: true, replyTo: seq });
    assert.equal(result.status, 200);
    const events = readEvents(w.dir, "demo");
    const msg = events.find((e) => e.seq === result.json.seq)!;
    const interrupt = events.at(-1)!;
    assert.deepEqual(
      [interrupt.kind, interrupt.casmId, interrupt.turn],
      ["coord.interrupt", coord.casmId, 1],
    );
    assert.deepEqual(
      [msg.thread, msg.interrupt, msg.replyTo, msg.assurance],
      ["coord", true, seq, "tailnet"],
    );
    assert.equal((await w.post(url, { text: "再度", interrupt: true })).status, 409);
    assert.equal((await w.post(url, { text: "通常", replyTo: msg.seq })).status, 200);
  } finally {
    w.cleanup();
  }
});
