import assert from "node:assert/strict";
import { mkdirSync, statSync, symlinkSync } from "node:fs";
import { IncomingMessage } from "node:http";
import type { ServerResponse } from "node:http";
import { Socket } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { writeByPerson, topicBody } from "../src/project/memory.ts";
import { atomicWrite } from "../src/state.ts";
import {
  append,
  archiveProject,
  deleteProject,
  initProject,
  listProjects,
  readConfig,
  readEvents,
  unarchiveProject,
} from "../src/project/store.ts";
import { allowedRepos, loadWebConfig } from "../src/project/web/config.ts";
import type { WebConfig } from "../src/project/web/config.ts";
import { createEnrollToken } from "../src/project/web/credentials.ts";
import { listProposals, proposeProject } from "../src/project/web/proposals.ts";
import { createWebHandler } from "../src/project/web/server.ts";
import { initGitRepo } from "./helpers.ts";
import { projectBox } from "./project-helpers.ts";
import { SoftAuthenticator } from "./soft-authenticator.ts";

const web: WebConfig = {
  owner: "owner@example.com",
  host: "home.example",
  httpsPort: 443,
  port: 7417,
  notify: { ntfy: null },
};
const tty = { assurance: "tty" } as const;

async function fixture(t: TestContext) {
  const box = projectBox();
  t.after(box.cleanup);
  const config = { ...web, repos: [box.repo] };
  const handle = await createWebHandler(box.dir, config);
  const origin = "https://" + config.host;
  const auth = new SoftAuthenticator(config.host, origin);
  function request(path: string, body?: unknown, owner = config.owner) {
    const req = new IncomingMessage(new Socket());
    req.url = path;
    req.method = body === undefined ? "GET" : "POST";
    req.headers = {
      host: config.host,
      origin,
      "tailscale-user-login": owner,
      "content-type": "application/json",
    };
    if (body !== undefined) req.push(Buffer.from(JSON.stringify(body)));
    req.push(null);
    return req;
  }
  const call = (path: string, body?: unknown, owner?: string) =>
    new Promise<{ status: number; json: any }>((resolve) => {
      let status = 0;
      const res = {
        writeHead(code: number) {
          status = code;
        },
        end(data: string) {
          resolve({ status, json: JSON.parse(data) });
        },
      };
      handle(request(path, body, owner), res as ServerResponse);
    });
  const ok = async (path: string, body?: unknown) => {
    const result = await call(path, body);
    assert.equal(result.status, 200, JSON.stringify(result));
    return result.json;
  };
  async function enroll() {
    const token = createEnrollToken(box.dir);
    const { challenge } = await ok("/api/enroll/options", { token });
    await ok("/api/enroll", { token, credential: auth.register(challenge) });
  }
  const sign = async (path: string, body: unknown = {}) => {
    const { challenge } = await ok(path + "-challenge", body);
    return { credential: auth.assert(challenge) };
  };
  return { ...box, config, auth, handle, request, call, ok, enroll, sign };
}

test("management lists active and archived projects and keeps the original index shape", async (t) => {
  const w = await fixture(t);
  initProject(w.dir, { name: "hidden", repo: w.repo });
  const hidden = archiveProject(w.dir, "hidden", tty);
  assert.deepEqual(await w.ok("/api/projects"), [{ name: "demo", threads: 0, open: 0, cards: 0 }]);
  const data = await w.ok("/api/projects/manage");
  assert.deepEqual(data.repos, [w.repo]);
  assert.deepEqual(data.proposals, []);
  assert.deepEqual(data.archived, [
    {
      name: "hidden",
      threads: 0,
      open: 0,
      working: 0,
      cards: 0,
      repo: w.repo,
      projectId: hidden.projectId,
      revision: 1,
      archivedAt: hidden.archivedAt,
      agents: hidden.agents,
      coordinator: "claude",
    },
  ]);
  assert.equal(data.active[0].archivedAt, null);
  assert.equal((await w.call("/api/p/hidden/inbox")).status, 200);
  assert.equal((await w.call("/api/p/hidden/say", { text: "hi" })).status, 400);
});

test("creation and lifecycle confirmations bind the fields, project identity and revision", async (t) => {
  const w = await fixture(t);
  await w.enroll();
  const create = "/api/projects/create";
  const fields = { name: "next", repo: w.repo, coordinator: "agy", agents: ["codex"] };
  const signed = await w.sign(create, fields);
  assert.equal((await w.call(create, fields)).status, 400);
  assert.equal((await w.call(create, { ...signed, name: "different" })).status, 400);
  assert.deepEqual(listProjects(w.dir), ["demo"]);
  await w.ok(create, signed);
  assert.equal(readConfig(w.dir, "next").coordinator, "agy");
  assert.deepEqual(readConfig(w.dir, "next").agents, fields.agents);
  assert.equal((await w.call(create, signed)).status, 400);

  const base = "/api/p/next/";
  for (const action of ["archive", "unarchive", "delete"]) {
    const path = base + action;
    const body = action === "delete" ? { confirmName: "next" } : {};
    if (action === "delete")
      assert.equal((await w.call(path + "-challenge", { confirmName: "demo" })).status, 400);
    const { challenge } = await w.ok(path + "-challenge", body);
    assert.equal((await w.call(path, body)).status, 400);
    assert.equal(
      (await w.call("/api/p/demo/" + action, { credential: w.auth.assert(challenge) })).status,
      400,
    );
    const wrong = action === "archive" ? "delete" : "archive";
    assert.equal(
      (await w.call(base + wrong, { credential: w.auth.assert(challenge) })).status,
      400,
    );
    await w.ok(path, { credential: w.auth.assert(challenge) });
    if (action !== "delete") {
      const last = readEvents(w.dir, "next").at(-1)!;
      assert.equal(last.assurance, "passkey");
      assert.equal(last.credential, w.auth.credentialId);
      assert.equal(last.by, web.owner);
    }
  }
  assert.deepEqual(listProjects(w.dir, "all"), ["demo"]);

  const del = "/api/p/demo/delete";
  const original = await w.sign(del, { confirmName: "demo" });
  archiveProject(w.dir, "demo", tty);
  unarchiveProject(w.dir, "demo", tty);
  assert.equal((await w.call(del, original)).status, 400);
  const fresh = await w.sign(del, { confirmName: "demo" });
  deleteProject(w.dir, "demo");
  initProject(w.dir, { name: "demo", repo: w.repo });
  // Bring the replacement to the same revision as the outstanding challenge.
  archiveProject(w.dir, "demo", tty);
  unarchiveProject(w.dir, "demo", tty);
  assert.equal((await w.call(del, fresh)).status, 400);
  assert.deepEqual(listProjects(w.dir), ["demo"]);
});

test("repo allow-list is canonical, shallow and fail-closed; both APIs hide arbitrary paths", async (t) => {
  const w = await fixture(t);
  const roots = join(w.root, "roots");
  const direct = join(roots, "direct");
  const nested = join(roots, "group", "nested");
  const inside = join(w.dir, "inside");
  for (const path of [direct, nested, inside]) {
    mkdirSync(path, { recursive: true });
    initGitRepo(path, w.env);
  }
  const alias = join(roots, "alias");
  symlinkSync(w.repo, alias);
  symlinkSync(roots, join(w.root, "linked-root"));
  mkdirSync(join(roots, "bad"));
  symlinkSync(join(w.repo, ".git"), join(roots, "bad", ".git"));
  assert.deepEqual(allowedRepos(w.dir, { ...web, repoRoots: [roots] }), [direct]);
  const cfg = join(w.dir, "web.json");
  atomicWrite(cfg, JSON.stringify(web));
  assert.deepEqual(allowedRepos(w.dir, loadWebConfig(w.dir)), []);
  atomicWrite(
    cfg,
    JSON.stringify({
      ...web,
      repos: [direct, w.repo, inside, roots, alias],
      repoRoots: [roots, join(w.root, "linked-root")],
    }),
  );
  assert.deepEqual(allowedRepos(w.dir, loadWebConfig(w.dir)), [direct, w.repo].toSorted());
  for (const route of ["/api/projects/create-challenge", "/api/project-proposals"]) {
    for (const repo of [nested, join(w.root, "absent"), w.repo + "/.", alias]) {
      assert.deepEqual(await w.call(route, { name: "next", repo, why: "reason" }), {
        status: 400,
        json: { error: "許可されたリポジトリではありません" },
      });
    }
  }
  await w.enroll();
  const credential = await w.sign("/api/projects/create", { name: "next", repo: w.repo });
  w.config.repos.length = 0;
  assert.equal((await w.call("/api/projects/create", credential)).status, 400);
  assert.deepEqual(listProjects(w.dir), ["demo"]);
});

test("tailnet proposals are validated; passkeys approve the proposed fields or reject one proposal", async (t) => {
  const w = await fixture(t);
  await w.enroll();
  const route = "/api/project-proposals";
  const fields = {
    name: "next",
    repo: w.repo,
    agents: ["codex"],
    coordinator: "agy",
    why: "調査用",
  };
  assert.equal((await w.call(route, fields, "other")).status, 403);
  for (const patch of [
    { name: "Bad" },
    { name: "demo" },
    { coordinator: "other" },
    { agents: [] },
    { agents: ["bogus"] },
    { why: "" },
    { why: "a".repeat(301) },
    { why: "a\nb" },
  ]) {
    assert.equal((await w.call(route, { ...fields, ...patch })).status, 400);
  }
  const first = await w.ok(route, { ...fields, from: "spoof" });
  const second = await w.ok(route, { ...fields, name: "another" });
  assert.equal(first.from, web.owner);
  assert.equal((await w.call(route, fields)).status, 400);
  assert.equal(statSync(join(w.dir, "web", "project-proposals.json")).mode & 0o777, 0o600);
  assert.deepEqual((await w.ok("/api/projects/manage")).proposals, [first, second]);
  const reject = route + "/" + first.id + "/reject";
  const rejectSecond = route + "/" + second.id + "/reject";
  const create = "/api/projects/create";
  const staleApproval = await w.sign(create, { proposalId: first.id });
  const { challenge } = await w.ok(reject + "-challenge", {});
  assert.equal((await w.call(reject, {})).status, 400);
  assert.equal((await w.call(rejectSecond, { credential: w.auth.assert(challenge) })).status, 400);
  await w.ok(reject, { credential: w.auth.assert(challenge) });
  assert.equal((await w.call(create, staleApproval)).status, 400);
  const approval = await w.sign(create, {
    proposalId: second.id,
    name: "spoof",
    agents: ["claude"],
  });
  await w.ok(create, approval);
  const project = readConfig(w.dir, "another");
  assert.equal(project.coordinator, "agy");
  assert.deepEqual(project.agents, ["codex"]);
  assert.deepEqual(listProjects(w.dir), ["another", "demo"]);
  assert.deepEqual(
    listProposals(w.dir).map((p) => [p.status, Boolean(p.resolvedAt)]),
    [
      ["rejected", true],
      ["approved", true],
    ],
  );
  assert.deepEqual((await w.ok("/api/projects/manage")).proposals, []);
  for (let i = 0; i < 20; i++)
    proposeProject(w.dir, w.config, { ...fields, name: "p" + i, from: "agent" });
  assert.equal((await w.call(route, fields)).status, 400);
});

test("approval leaves the proposal pending if the project name was taken", async (t) => {
  const w = await fixture(t);
  await w.enroll();
  const proposal = await w.ok("/api/project-proposals", {
    name: "next",
    repo: w.repo,
    why: "new work",
  });
  const approve = "/api/projects/create";
  const signature = await w.sign(approve, { proposalId: proposal.id });
  initProject(w.dir, { name: "next", repo: w.repo, coordinator: "agy" });
  assert.equal((await w.call(approve, signature)).status, 400);
  assert.equal(readConfig(w.dir, "next").coordinator, "agy");
  assert.deepEqual(listProposals(w.dir), [proposal]);
});

test("a project that starts working after confirmation returns HTTP 409", async (t) => {
  const w = await fixture(t);
  await w.enroll();
  const archive = "/api/p/demo/archive";
  const del = "/api/p/demo/delete";
  const archiveSignature = await w.sign(archive);
  const deleteSignature = await w.sign(del, { confirmName: "demo" });
  append(w.dir, "demo", { kind: "thread.created", thread: "t-0123abcd", origin: "human" });
  assert.equal((await w.call(archive, archiveSignature)).status, 409);
  assert.equal((await w.call(del, deleteSignature)).status, 409);
});

for (const action of ["deleted", "archived"] as const) {
  test("SSE ends when a project is " + action, { timeout: 4000 }, async (t) => {
    const w = await fixture(t);
    const finished = new Promise<string>((resolve) => {
      const res = {
        writeHead() {},
        write() {},
        on() {},
        end(text: string) {
          resolve(text);
        },
      };
      w.handle(w.request("/api/p/demo/events"), res as unknown as ServerResponse);
    });
    if (action === "deleted") deleteProject(w.dir, "demo");
    else archiveProject(w.dir, "demo", tty);
    assert.match(await finished, new RegExp("event: " + action));
  });
}

test("creation validates and binds coordinator overrides before saving", async (t) => {
  const w = await fixture(t);
  await w.enroll();
  const path = "/api/projects/create";
  const fields = {
    name: "my-app",
    repo: w.repo,
    coordinator: "codex",
    coordinatorModel: "gpt-5",
    coordinatorEffort: "high",
  };
  for (const patch of [
    { coordinatorEffort: "wrong" },
    { coordinatorEffort: ["high"] },
    { coordinatorModel: "--flag" },
    { coordinatorModel: 123 },
    { name: "help" },
    { name: "demo" },
    { name: "BAD" },
    { agents: [] },
    { coordinator: "bad" },
  ]) {
    const res = await w.call(path + "-challenge", { ...fields, ...patch });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /[ぁ-ん]/);
    assert.doesNotMatch(res.json.error, /--/);
  }
  const signed = await w.sign(path, fields);
  for (const patch of [{ coordinatorModel: "other" }, { coordinatorEffort: "low" }]) {
    assert.equal((await w.call(path, { ...signed, ...patch })).status, 400);
  }
  await w.ok(path, signed);
  assert.equal(readConfig(w.dir, fields.name).coordinatorModel, fields.coordinatorModel);
  assert.equal(readConfig(w.dir, fields.name).coordinatorEffort, fields.coordinatorEffort);
  assert.match((await w.call(path, signed)).json.error, /パスキー/);
  assert.match((await w.call(path, {})).json.error, /パスキー/);
  const defaults = await w.sign(path, { name: "defaults", repo: w.repo });
  assert.equal((await w.call(path, { ...defaults, coordinatorModel: "other" })).status, 400);
  await w.ok(path, defaults);
  assert.equal(readConfig(w.dir, "defaults").coordinatorModel, undefined);
  assert.equal(readConfig(w.dir, "defaults").coordinatorEffort, undefined);
});

test("management distinguishes unconfigured and excluded paths and expands only configured home paths", async (t) => {
  const w = await fixture(t);
  const path = "/api/projects/manage";
  w.config.repos = [];
  assert.equal((await w.ok(path)).reposConfigured, false);
  const home = process.env.HOME;
  process.env.HOME = w.root;
  t.after(() => {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
  });
  symlinkSync(w.repo, join(w.root, "alias"));
  w.config.repos = ["~/alias", "~/missing"];
  const excluded = await w.ok(path);
  assert.equal(excluded.reposConfigured, true);
  assert.deepEqual(excluded.repos, []);
  w.config.repos.push("~/repo");
  assert.deepEqual((await w.ok(path)).repos, [w.repo]);
  assert.deepEqual(allowedRepos(w.dir, { ...web, repoRoots: ["~"] }), [w.repo]);
  assert.equal(
    (await w.call("/api/projects/create-challenge", { name: "next", repo: "~/repo" })).status,
    400,
  );
});

test("memory deletion requires owner and a fresh passkey bound to the topic and version", async (t) => {
  const w = await fixture(t);
  await w.enroll();
  const write = (text: string) =>
    writeByPerson(w.dir, "demo", { topic: "rules", op: "replace", text });
  write("before");
  const detail = "/api/p/demo/memory/rules";
  const path = detail + "/delete";
  const challenge = path + "-challenge";
  const { version } = await w.ok(detail);
  assert.equal((await w.call(challenge, { version }, "other@example.com")).status, 403);
  assert.equal((await w.call(path, {})).status, 400);
  assert.equal((await w.call(challenge, {})).status, 400);
  assert.equal((await w.call(challenge.replace("rules", "..%2Fbad"), { version })).status, 400);
  assert.equal((await w.call(challenge.replace("rules", "missing"), { version })).status, 404);
  const stale = await w.sign(path, { version });
  write("after");
  assert.equal((await w.call(path, stale)).status, 400);
  assert.equal((await w.call(challenge, { version })).status, 400);
  assert.equal(topicBody(w.dir, "demo", "rules"), "after\n");
  const signed = await w.sign(path, await w.ok(detail));
  assert.equal((await w.call(path.replace("rules", "other"), signed)).status, 400);
  assert.equal((await w.call(path, signed, "other@example.com")).status, 403);
  await w.ok(path, signed);
  assert.equal((await w.call(path, signed)).status, 400);
  assert.equal((await w.call(detail)).status, 404);
  assert.deepEqual(await w.ok("/api/p/demo/memory"), { topics: [] });
  const audit = readEvents(w.dir, "demo").at(-1)!;
  assert.equal(audit.kind, "memory.deleted");
  assert.equal(audit.assurance, "passkey");
  assert.equal(audit.by, web.owner);
  write("again");
  const pending = await w.sign(path, await w.ok(detail));
  archiveProject(w.dir, "demo", tty);
  assert.equal((await w.call(path, pending)).status, 400);
  assert.equal((await w.call(challenge, { version })).status, 400);
  assert.equal(topicBody(w.dir, "demo", "rules"), "again\n");
});
