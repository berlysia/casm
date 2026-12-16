import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { test } from "node:test";
import { parseAgyModels } from "../src/models.ts";
import type { ModelCatalog } from "../src/models.ts";
import { readConfig, readEvents } from "../src/project/store.ts";
import { createEnrollToken } from "../src/project/web/credentials.ts";
import { createWebHandler } from "../src/project/web/server.ts";
import { coordinatorLabel, modelLabel } from "../src/project/web/client/model/models.ts";
import { projectBox } from "./project-helpers.ts";
import { SoftAuthenticator } from "./soft-authenticator.ts";

const config = { host: "hub.test", owner: "me", port: 0, httpsPort: 443, notify: { ntfy: null } };
const origin = "https://hub.test";

async function windowBox(codex?: ModelCatalog) {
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
        return {
          models: parseAgyModels(
            "Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-pro-orchestrator-neon\tOrchestrator (Neon)\n",
          ),
        };
      if (agent === "codex") {
        if (codex) return codex;
        throw new Error("codex missing");
      }
      return { models: [] };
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
      "agy · 既定（Orchestrator (Neon)）",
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
});

test("codex's own default names the model and effort; the others stay unnamed without a source", async () => {
  const w = await windowBox({
    models: [
      { id: "gpt-6.3-astra", label: "GPT-6.3-Astra", effort: "medium" },
      { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", effort: "low" },
    ],
    default: { model: "gpt-6.3-astra", effort: "medium" },
  });
  try {
    const { value } = await w.call("/api/models");
    const codex = value.agents.find((a: { agent: string }) => a.agent === "codex");
    assert.deepEqual(codex.default, { model: "gpt-6.3-astra", effort: "medium" });
    const none = { agent: "codex", model: null, effort: null };
    assert.equal(modelLabel(none, value), "codex · 既定（GPT-6.3-Astra・medium）");
    assert.equal(coordinatorLabel(none, value), "codex · 既定（GPT-6.3-Astra・medium）");
    assert.equal(
      coordinatorLabel({ ...none, effort: "high" }, value),
      "codex · 既定（GPT-6.3-Astra） · high",
    );
    // A chosen model with no effort runs that model's own default effort.
    const sol = { agent: "codex", model: "gpt-6.2-sol", effort: null };
    assert.equal(coordinatorLabel(sol, value), "codex · gpt-6.2-sol · effort 既定（low）");
    assert.equal(modelLabel(sol, value), "codex · gpt-6.2-sol");
    // A session that ran names the model it ran, even when the default moved since.
    assert.equal(modelLabel(none, value, "gpt-6.2-sol"), "codex · 既定（GPT-6.2-Sol・low）");
    // No settings under this HOME: claude's default is not guessed until a session reports one.
    const claude = { agent: "claude", model: null, effort: null };
    assert.equal(coordinatorLabel(claude, value), "claude · 既定のモデル · effort 既定");
    // This box lists no claude models, so the id the session reported is shown as is.
    assert.equal(modelLabel(claude, value, "claude-opus-5-5"), "claude · 既定（claude-opus-5-5）");
    assert.equal(
      coordinatorLabel(claude, value, "claude-opus-5-5"),
      "claude · 既定（claude-opus-5-5） · effort 既定",
    );
  } finally {
    w.cleanup();
  }
});
