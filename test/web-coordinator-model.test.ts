import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { test } from "node:test";
import { parseAgyModels, parseCodexModels } from "../src/models.ts";
import { readConfig, readEvents } from "../src/project/store.ts";
import { createEnrollToken } from "../src/project/web/credentials.ts";
import { createWebHandler } from "../src/project/web/server.ts";
import { modelLabel } from "../src/project/web/client/model/models.ts";
import { projectBox } from "./project-helpers.ts";
import { SoftAuthenticator } from "./soft-authenticator.ts";

const config = { host: "hub.test", owner: "me", port: 0, httpsPort: 443, notify: { ntfy: null } };
const origin = "https://hub.test";

async function windowBox() {
  const box = projectBox();
  const home = join(box.root, "home");
  mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(
    join(home, ".gemini", "antigravity-cli", "settings.json"),
    JSON.stringify({ model: "Orchestrator (Neon)" }),
  );
  let listed = 0;
  const handler = await createWebHandler(box.dir, config, {
    env: { HOME: home },
    listModels: async (agent) => {
      listed++;
      if (agent === "agy")
        return parseAgyModels(
          "Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-pro-orchestrator-neon\tOrchestrator (Neon)\n",
        );
      if (agent === "codex") throw new Error("codex missing");
      return [];
    },
  });
  function call(path: string, body?: unknown) {
    let output = "";
    const socket = new Duplex({
      read() {},
      write(chunk, _encoding, cb) {
        output += chunk.toString();
        cb();
      },
    }) as Socket;
    const req = new IncomingMessage(socket);
    req.url = path;
    req.method = body === undefined ? "GET" : "POST";
    req.headers = {
      host: config.host,
      "tailscale-user-login": config.owner,
      origin,
      "content-type": "application/json",
    };
    if (body !== undefined) req.push(Buffer.from(JSON.stringify(body)));
    req.push(null);
    req.complete = true;
    const res = new ServerResponse(req);
    res.assignSocket(socket);
    const finished = once(res, "finish");
    handler(req, res);
    return (async () => {
      await finished;
      return { status: res.statusCode, value: JSON.parse(output.split("\r\n\r\n")[1]!) };
    })();
  }
  return { ...box, call, listed: () => listed };
}

test("the model list names agy's default by id and survives a CLI that fails", async () => {
  const w = await windowBox();
  try {
    const { status, value } = await w.call("/api/models");
    assert.equal(status, 200);
    const agy = value.agents.find((a: { agent: string }) => a.agent === "agy");
    assert.equal(agy.default.model, "gemini-pro-orchestrator-neon");
    assert.equal(agy.models.length, 2);
    const codex = value.agents.find((a: { agent: string }) => a.agent === "codex");
    assert.deepEqual(codex.models, []);
    assert.ok(codex.efforts.includes("high"));
    await w.call("/api/models");
    assert.equal(w.listed(), 3, "lists are cached");
    assert.equal(
      modelLabel({ agent: "agy", model: null, effort: null }, value),
      "agy · gemini-pro-orchestrator-neon（既定）",
    );
    assert.equal(
      modelLabel({ agent: "codex", model: null, effort: null }, value),
      "codex · 既定のモデル",
    );
    assert.equal(
      modelLabel({ agent: "codex", model: "gpt-x", effort: "high" }, value),
      "codex · gpt-x · high",
    );
  } finally {
    w.cleanup();
  }
});

test("switching the coordinator from the window takes a passkey bound to the choice", async () => {
  const w = await windowBox();
  try {
    const passkey = new SoftAuthenticator(config.host, origin);
    const token = createEnrollToken(w.dir);
    const options = await w.call("/api/enroll/options", { token });
    assert.equal(
      (
        await w.call("/api/enroll", {
          token,
          name: "test",
          credential: passkey.register(options.value.challenge),
        })
      ).status,
      200,
    );
    const inbox = await w.call("/api/p/demo/inbox");
    assert.deepEqual(inbox.value.coordinator, { agent: "claude", model: null, effort: null });

    assert.equal(
      (await w.call("/api/p/demo/coordinator-challenge", { agent: "opencode" })).status,
      400,
    );
    assert.equal(
      (await w.call("/api/p/demo/coordinator-challenge", { agent: "agy", effort: "nope" })).status,
      400,
    );
    assert.equal((await w.call("/api/p/demo/coordinator", {})).status, 400);

    const challenge = await w.call("/api/p/demo/coordinator-challenge", {
      agent: "agy",
      model: "gemini-4-neon-high",
      effort: "",
    });
    assert.equal(challenge.status, 200);
    // The body cannot change what the passkey approved.
    const result = await w.call("/api/p/demo/coordinator", {
      agent: "codex",
      credential: passkey.assert(challenge.value.challenge),
    });
    assert.equal(result.status, 200);
    assert.deepEqual(result.value, { agent: "agy", model: "gemini-4-neon-high", effort: null });
    const saved = readConfig(w.dir, "demo");
    assert.equal(saved.coordinator, "agy");
    assert.equal(saved.coordinatorModel, "gemini-4-neon-high");
    assert.equal(saved.coordinatorEffort, undefined);
    const configured = readEvents(w.dir, "demo").filter((e) => e.kind === "coordinator.configured");
    assert.equal(configured.length, 1);
    assert.equal(configured[0]!.origin, "human");
    assert.equal(
      (
        await w.call("/api/p/demo/coordinator", {
          credential: passkey.assert(challenge.value.challenge),
        })
      ).status,
      400,
      "a challenge is used once",
    );
    const after = await w.call("/api/p/demo/inbox");
    assert.deepEqual(after.value.coordinator, {
      agent: "agy",
      model: "gemini-4-neon-high",
      effort: null,
    });
  } finally {
    w.cleanup();
  }
});

test("model lists parse the CLIs' output", () => {
  assert.deepEqual(parseAgyModels("Fetching available models...\na-1\tA One\n\n"), [
    { id: "a-1", label: "A One" },
  ]);
  assert.deepEqual(
    parseCodexModels(
      JSON.stringify({
        models: [
          { slug: "gpt-a", display_name: "GPT-A", visibility: "list" },
          { slug: "gpt-hidden", visibility: "hide" },
        ],
      }),
    ),
    [{ id: "gpt-a", label: "GPT-A" }],
  );
});
