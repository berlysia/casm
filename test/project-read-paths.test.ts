import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { manageReadPaths, readPathOperation, readPathVersion } from "../src/project/read-paths.ts";
import { readConfig, readEvents } from "../src/project/store.ts";
import { createEnrollToken } from "../src/project/web/credentials.ts";
import { createWebHandler } from "../src/project/web/server.ts";
import { cli } from "./helpers.ts";
import { projectBox, webJson } from "./project-helpers.ts";
import { SoftAuthenticator } from "./soft-authenticator.ts";

test("read paths require the person for listing and changes, rotate on replacement", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const version = () => readPathVersion(readConfig(box.dir, "demo"));
  const path = join(box.root, "docs");
  mkdirSync(path, { mode: 0o700 });
  const input = { action: "set", alias: "docs", path, expiresAt: Date.now() + 60_000 };
  for (const fields of [
    { alias: "shared" },
    { alias: "__proto__" },
    { expiresAt: 0 },
    { path: "../tmp" },
  ])
    assert.throws(() => readPathOperation({ ...input, ...fields }));
  for (const args of [
    ["list"],
    ["set", "docs", path, new Date(input.expiresAt).toISOString()],
    ["remove", "docs"],
  ]) {
    const result = await cli({ ...box.env, CASM_SELF: "worker" }, [
      "project",
      "read-paths",
      "demo",
      ...args,
    ]);
    assert.equal(result.code, 13, result.stderr);
    assert.equal(result.stdout, "");
  }
  assert.throws(
    () => manageReadPaths(box.dir, "demo", { action: "list" }, { assurance: "tailnet" }, version()),
    /本人確認/,
  );
  const set = (root = path) =>
    manageReadPaths(
      box.dir,
      "demo",
      readPathOperation({ ...input, path: root }),
      { assurance: "tty" },
      version(),
    );
  assert.throws(() => set(box.dir));
  assert.equal(version().readPathsRevision, 0);
  set();
  const id = () => readConfig(box.dir, "demo").allowedReadPaths!.docs!.id;
  const first = id();
  set();
  assert.notEqual(id(), first);
  assert.equal(readEvents(box.dir, "demo").at(-1)?.assurance, "tty");
});

test("read path passkeys bind the operation, project, path and revision, including list", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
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
  const path = join(box.root, "reports");
  mkdirSync(path, { mode: 0o700 });
  const url = "/api/p/demo/read-paths";
  const auth = new SoftAuthenticator("hub.test", "https://hub.test");
  const token = createEnrollToken(box.dir);
  const enrollment = await webJson(server, "/api/enroll/options", { token });
  await webJson(server, "/api/enroll", { token, credential: auth.register(enrollment.challenge) });
  const challenge = async (input: object) =>
    (await webJson(server, url + "-challenge", input)).challenge;
  const list = { action: "list" };
  const remove = { action: "remove", alias: "reports" };
  const entry = { alias: "reports", path, expiresAt: Date.now() + 60_000 };
  const set = { action: "set", ...entry };
  for (const input of [list, set, remove])
    await assert.rejects(webJson(server, url, input), /passkey/);
  const stale = await challenge(remove);
  const body = { ...remove, path: "/", credential: auth.assert(await challenge(set)) };
  await assert.rejects(webJson(server, "/api/p/other/read-paths", body), /another project/);
  assert.deepEqual((await webJson(server, url, body)).paths, [entry]);
  await assert.rejects(webJson(server, url, body), /not live/);
  await assert.rejects(
    webJson(server, url, { credential: auth.assert(stale) }),
    /設定が変わりました/,
  );
  const result = await webJson(server, url, {
    ...remove,
    credential: auth.assert(await challenge(list)),
  });
  assert.deepEqual(result.paths, [entry]);
  assert.deepEqual(
    (await webJson(server, url, { credential: auth.assert(await challenge(remove)) })).paths,
    [],
  );
  assert.deepEqual(readConfig(box.dir, "demo").allowedReadPaths, {});
  const events = readEvents(box.dir, "demo").filter((e) => e.kind === "read-path.changed");
  assert.deepEqual(
    events.map((e) => [e.action, e.alias, e.assurance, e.by]),
    [
      ["set", "reports", "passkey", "owner"],
      ["remove", "reports", "passkey", "owner"],
    ],
  );
  assert.ok(!JSON.stringify(events).includes(path));
});
