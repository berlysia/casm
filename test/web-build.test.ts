import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import type { OutgoingHttpHeaders } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { webStaticHash } from "../src/project/runtime.ts";
import { buildWeb, ensureWebBuild } from "../src/project/web/build.ts";
import { createWebHandler } from "../src/project/web/server.ts";

const config = {
  host: "hub.tail0000.ts.net",
  owner: "owner@example.test",
  httpsPort: 443,
  port: 0,
  notify: { ntfy: null },
};
const csp =
  "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

function tempOutdir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "casm-web-build-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "dist");
}

async function get(
  t: TestContext,
  handler: Awaited<ReturnType<typeof createWebHandler>>,
  path: string,
) {
  const req = new IncomingMessage(new Socket());
  req.method = "GET";
  req.url = path;
  req.headers = { host: config.host, "tailscale-user-login": config.owner };
  const res = new ServerResponse(req);
  // Capture the response from the real handler before Node writes it to a socket.
  let headers: OutgoingHttpHeaders = {};
  const writeHead = res.writeHead.bind(res);
  t.mock.method(res, "writeHead", (status: number, sent: OutgoingHttpHeaders) => {
    headers = sent;
    return writeHead(status, sent);
  });
  const { promise, resolve } = Promise.withResolvers<unknown>();
  t.mock.method(res, "end", (body: unknown) => {
    resolve(body);
    return res;
  });
  handler(req, res);
  return { body: await promise, status: res.statusCode, headers };
}

test("the handler serves the built pages and only manifest assets", async (t) => {
  const outdir = tempOutdir(t);
  const { dir, assets } = await buildWeb({ outdir });
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  assert.deepEqual(manifest, assets);
  assert.deepEqual(
    Object.keys(assets).toSorted(),
    readdirSync(join(dir, "assets"))
      .map((name) => `/assets/${name}`)
      .toSorted(),
  );
  const html = readFileSync(join(dir, "index.html"));
  assert.ok(html.includes('data-static-hash="' + webStaticHash() + '"'));
  const script = Object.keys(assets).find((path) => /^\/assets\/app-[A-Z0-9]+\.js$/.test(path));
  const style = Object.keys(assets).find((path) => /^\/assets\/app-[A-Z0-9]+\.css$/.test(path));
  const diffStyle = Object.keys(assets).find((path) =>
    /^\/assets\/diff-style-[A-Z0-9]+\.css$/.test(path),
  );
  assert.ok(script && style && diffStyle);
  assert.ok(html.includes(`data-diff-css="${diffStyle}"`));
  assert.ok(!html.includes(`href="${diffStyle}"`));
  const scripts = [...html.toString().matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1);
  assert.ok(scripts[0]![1]!.includes(`type="module" src="${script}"`));
  assert.equal(scripts[0]![2]!.trim(), "");
  assert.ok(html.includes(`href="${style}"`));
  assert.doesNotMatch(html.toString(), /<style[\s>]|\sstyle\s*=|\son[a-z]+\s*=/i);
  assert.equal(assets[script], "text/javascript; charset=utf-8");
  assert.equal(assets[style], "text/css; charset=utf-8");

  writeFileSync(join(dir, "assets", "unlisted.js"), "unlisted");
  const handler = await createWebHandler(outdir, config, { outdir });
  for (const path of ["/", "/enroll"]) {
    const { body, status, headers } = await get(t, handler, path);
    assert.equal(status, 200, path);
    assert.deepEqual(body, html);
    assert.equal(headers["content-type"], "text/html; charset=utf-8");
    assert.equal(headers["cache-control"], "no-store");
    assert.equal(headers["content-security-policy"], csp);
  }
  for (const [path, type] of Object.entries(assets)) {
    const { body, status, headers } = await get(t, handler, path);
    assert.equal(status, 200, path);
    assert.deepEqual(body, readFileSync(join(dir, path.slice(1))));
    assert.equal(headers["content-type"], type);
    assert.equal(headers["cache-control"], "private, max-age=31536000, immutable");
    assert.equal(headers["content-security-policy"], csp);
  }
  for (const path of [
    "/assets/",
    "/assets/unknown.js",
    "/vendor/diff2html.min.css",
    "/assets/unlisted.js",
    "/assets/../",
    "/assets/%2e%2e/enroll",
    "/app.js",
    "/style.css",
    "/index.html",
  ]) {
    assert.equal((await get(t, handler, path)).status, 404, path);
  }
});

test("handler startup builds missing output and reuses fresh output", async (t) => {
  const outdir = tempOutdir(t);
  const manifest = join(outdir, "current", "manifest.json");
  assert.equal(statSync(manifest, { throwIfNoEntry: false }), undefined);
  const [handler] = await Promise.all([
    createWebHandler(outdir, config, { outdir }),
    createWebHandler(outdir, config, { outdir }),
  ]);
  assert.equal((await get(t, handler, "/")).status, 200);
  const before = statSync(manifest);
  await createWebHandler(outdir, config, { outdir });
  const after = statSync(manifest);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(readdirSync(outdir).filter((name) => name.startsWith("build-")).length, 1);

  // Restoring a previous build can leave all mtimes newer than the checkout.
  const index = join(outdir, "current", "index.html");
  writeFileSync(index, readFileSync(index, "utf8").replace(webStaticHash(), "0".repeat(64)));
  await createWebHandler(outdir, config, { outdir });
  assert.ok(readFileSync(index, "utf8").includes(webStaticHash()));
  const repaired = statSync(manifest);
  assert.notEqual(repaired.ino, before.ino);

  utimesSync(manifest, 0, 0);
  const rebuilt = await ensureWebBuild({ outdir });
  assert.notEqual(statSync(manifest).ino, repaired.ino);
  assert.equal(statSync(manifest).ino, statSync(join(rebuilt.dir, "manifest.json")).ino);
  assert.equal((await get(t, handler, "/enroll")).status, 200);
});

test("a running handler keeps serving its build after newer builds remove it", async (t) => {
  const outdir = tempOutdir(t);
  const { dir, assets } = await buildWeb({ outdir });

  // Mark the original files so serving the same paths from a newer build would fail the test.
  const index = join(dir, "index.html");
  appendFileSync(index, "\n<!-- original build -->\n");
  const html = readFileSync(index);
  const originalAssets = Object.keys(assets).map((path) => {
    const file = join(dir, path.slice(1));
    appendFileSync(file, "\n/* original build */\n");
    return [path, readFileSync(file)] as const;
  });
  const handler = await createWebHandler(outdir, config, { outdir });

  utimesSync(dir, 0, 0);
  for (let generation = 0; generation < 3; generation += 1) await buildWeb({ outdir });
  assert.equal(statSync(dir, { throwIfNoEntry: false }), undefined);

  for (const [path, expected] of [["/", html], ["/enroll", html], ...originalAssets] as const) {
    const { body, status } = await get(t, handler, path);
    assert.equal(status, 200, path);
    assert.deepEqual(body, expected, path);
  }
});

test("builds keep recent generations and prune old builds and stale staging", async (t) => {
  const outdir = tempOutdir(t);
  const first = await buildWeb({ outdir });
  const second = await buildWeb({ outdir });
  const handler = await createWebHandler(outdir, config, { outdir });
  const stale = join(outdir, ".build-stale");
  const recent = join(outdir, ".build-recent");
  mkdirSync(stale);
  mkdirSync(recent);
  utimesSync(stale, 0, 0);
  const recentBuild = new Date(Date.now() - 90_000);
  utimesSync(first.dir, recentBuild, recentBuild);

  const third = await buildWeb({ outdir });
  assert.ok(statSync(first.dir).isDirectory());

  const old = new Date(Date.now() - 3 * 60 * 1000);
  for (const { dir } of [first, second, third]) utimesSync(dir, old, old);
  const fourth = await buildWeb({ outdir });
  assert.equal(readlinkSync(join(outdir, "current")), basename(fourth.dir));
  assert.deepEqual(
    readdirSync(outdir)
      .filter((name) => name.startsWith("build-"))
      .toSorted(),
    [basename(third.dir), basename(fourth.dir)].toSorted(),
  );
  assert.equal(statSync(stale, { throwIfNoEntry: false }), undefined);
  assert.ok(statSync(recent).isDirectory());
  assert.equal((await get(t, handler, "/")).status, 200);
});
