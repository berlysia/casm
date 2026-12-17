import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import type { WebConfig } from "../src/project/web/config.ts";
import { browserOpener, listening, windowUrl } from "../src/project/web/open.ts";
import { cli, sandbox } from "./helpers.ts";
import { needs } from "./requirements.ts";

const needsTcp = await needs("tcp-listen");

const config: WebConfig = {
  owner: "me@example.com",
  host: "box.tail.ts.net",
  httpsPort: 8444,
  port: 7417,
  notify: { ntfy: null },
};

test("the window URL names the Serve address and, with a project, its page", () => {
  assert.equal(windowUrl(config, null), "https://box.tail.ts.net:8444/");
  assert.equal(windowUrl(config, "casm-ui"), "https://box.tail.ts.net:8444/#/p/casm-ui");
  assert.equal(windowUrl({ ...config, httpsPort: 443 }, null), "https://box.tail.ts.net/");
});

test("a browser is opened only on a desktop, never over ssh", () => {
  assert.equal(browserOpener("darwin", {}), "open");
  assert.equal(browserOpener("darwin", { SSH_CONNECTION: "1 2 3 4" }), null);
  assert.equal(browserOpener("linux", { PATH: "" }), null);
  assert.equal(browserOpener("win32", {}), null);
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

test(
  "web open prints the URL and says when nothing listens; web refuses a second start",
  needsTcp,
  async () => {
    const box = sandbox();
    try {
      const port = await freePort();
      mkdirSync(box.dir, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(box.dir, "web.json"),
        JSON.stringify({ owner: "me@example.com", host: "box.tail.ts.net", httpsPort: 8444, port }),
        { mode: 0o600 },
      );
      const idle = await cli(box.env, ["web", "open", "demo", "--print"]);
      assert.equal(idle.code, 0, idle.stderr);
      assert.equal(idle.stdout, "https://box.tail.ts.net:8444/#/p/demo\n");
      assert.match(idle.stderr, /not running/);

      const other = createServer((socket) => socket.destroy());
      await new Promise<void>((resolve) => other.listen(port, "127.0.0.1", resolve));
      try {
        assert.equal(await listening(port), true);
        const running = await cli(box.env, ["web", "open", "--print"]);
        assert.equal(running.code, 0);
        assert.equal(running.stderr, "");
        const second = await cli(box.env, ["web"]);
        assert.equal(second.code, 1);
        assert.match(second.stderr, /already running/);
      } finally {
        await new Promise<void>((resolve) => other.close(() => resolve()));
      }
    } finally {
      box.cleanup();
    }
  },
);
