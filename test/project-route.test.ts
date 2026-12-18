import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { read } from "../src/project/protocol.ts";
import { close, say } from "../src/project/human.ts";
import { runHub } from "../src/project/hub.ts";
import { route } from "../src/project/route.ts";
import {
  append,
  projectPath,
  readConfig,
  readEvents,
  setCoordinator,
} from "../src/project/store.ts";
import { newThread } from "../src/project/thread.ts";
import { sessions } from "../src/run.ts";
import { human, hubOnce, projectBox, settle } from "./project-helpers.ts";

const kinds = (box: ReturnType<typeof projectBox>, kind: string) =>
  readEvents(box.dir, "demo").filter((e) => e.kind === kind);
function configure(box: ReturnType<typeof projectBox>, patch: Record<string, unknown>): void {
  const path = join(projectPath(box.dir, "demo"), "project.json");
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...patch }));
}
// A command that prints its stdin to a log and answers with a fixed line.
function script(box: ReturnType<typeof projectBox>, name: string, out: string, code = 0): string[] {
  const path = join(box.root, `${name}.mjs`);
  writeFileSync(
    path,
    `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(join(box.root, `${name}.log`))}, readFileSync(0, "utf8"));
process.stdout.write(${JSON.stringify(out)});
process.exitCode = ${code};`,
  );
  return [process.execPath, path];
}
const requestAuto = (box: ReturnType<typeof projectBox>) =>
  append(box.dir, "demo", {
    kind: "thread.requested",
    origin: "agent",
    thread: "coord",
    agent: "auto",
    title: "調べる",
    brief: "調べて",
    mode: "read-only",
    workKind: "research",
    size: "S",
    tainted: false,
  });

test("the router picks the agent and model for auto", async () => {
  const box = projectBox({}, { agents: ["claude", "codex"] });
  try {
    configure(box, {
      router: { command: script(box, "router", '{"v":1,"agent":"codex","model":"gpt-x"}\n') },
    });
    box.setResult("ok");
    const request = requestAuto(box);
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    const [routed] = kinds(box, "thread.routed");
    assert.equal(routed!.about, request.seq);
    assert.equal(routed!.by, "router");
    const created = kinds(box, "thread.created").find((e) => e.requestSeq === request.seq)!;
    assert.equal(created.agent, "codex");
    const record = sessions(box.dir).find((r) => r.casmId === created.casmId)!;
    assert.equal(record.model, "gpt-x");
    const input = JSON.parse(readFileSync(join(box.root, "router.log"), "utf8"));
    assert.deepEqual(
      { v: input.v, kind: input.kind, size: input.size },
      { v: 1, kind: "research", size: "S" },
    );
  } finally {
    box.cleanup();
  }
});

test("a bad router falls back to the default agent; wait refuses", async () => {
  const box = projectBox({}, { agents: ["claude", "codex"] });
  try {
    const config = () => readConfig(box.dir, "demo");
    const request = { kind: "impl", size: "M", title: "t" };
    for (const [out, code] of [
      ['{"v":1,"agent":"grok"}', 0],
      ["not json", 0],
      ['{"v":1,"agent":"codex"}', 1],
    ] as const) {
      configure(box, { router: { command: script(box, "r", out, code) } });
      const routed = route(config(), request, box.env);
      assert.ok(!("wait" in routed));
      assert.equal(routed.agent, "claude");
      assert.equal(routed.by, "default");
    }
    configure(box, { router: { command: script(box, "w", '{"v":1,"wait":true}') } });
    const req = requestAuto(box);
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    const refused = kinds(box, "thread.refused").find((e) => e.about === req.seq)!;
    assert.equal(refused.reason, "wait");
  } finally {
    box.cleanup();
  }
});

test("auto without work and size is rejected", () => {
  const out = read(
    `@casm ${JSON.stringify({ kind: "thread.new", agent: "auto", title: "t", brief: "b", work: "nope" })}`,
    "coordinator",
  );
  assert.equal(out.events.length, 0);
  assert.equal(out.rejected.length, 1);
});

test("a closed thread with a verdict is recorded once", async () => {
  const box = projectBox();
  try {
    configure(box, { recorder: { command: script(box, "rec", "") } });
    box.setResult("ok");
    const created = await newThread(box.dir, box.env, {
      project: "demo",
      agent: "codex",
      brief: "x",
      origin: "human",
      mode: "read-only",
    });
    await settle(box.dir);
    close(box.dir, "demo", created.thread, "adopted", {}, human);
    await runHub(box.dir, box.env, hubOnce);
    await runHub(box.dir, box.env, hubOnce);
    const lines = readFileSync(join(box.root, "rec.log"), "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    const sent = JSON.parse(lines[0]!);
    assert.equal(sent.verdict, "adopted");
    assert.equal(sent.agent, "codex");
    assert.equal(sent.kind, null);
    assert.equal(kinds(box, "recorder.done").length, 1);
    configure(box, { recorder: { command: script(box, "bad", "", 3) } });
    const second = await newThread(box.dir, box.env, {
      project: "demo",
      agent: "codex",
      brief: "y",
      origin: "human",
      mode: "read-only",
    });
    await settle(box.dir);
    close(box.dir, "demo", second.thread, "discarded", {}, human);
    await runHub(box.dir, box.env, hubOnce);
    assert.equal(kinds(box, "recorder.failed")[0]!.thread, second.thread);
  } finally {
    box.cleanup();
  }
});

test("the coordinator may name a thread's model and effort; project.json names its own", async () => {
  const box = projectBox({}, { agents: ["claude", "codex"] });
  try {
    configure(box, { coordinatorModel: "coord-model", coordinatorEffort: "high" });
    box.setResult("ok");
    const request = append(box.dir, "demo", {
      kind: "thread.requested",
      origin: "agent",
      thread: "coord",
      agent: "codex",
      title: "設計",
      brief: "設計して",
      mode: "read-only",
      model: "design-model",
      effort: "xhigh",
      tainted: false,
    });
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    const created = kinds(box, "thread.created").find((e) => e.requestSeq === request.seq)!;
    const record = sessions(box.dir).find((r) => r.casmId === created.casmId)!;
    assert.equal(record.model, "design-model");
    assert.equal(record.effort, "xhigh");

    say(box.dir, "demo", "進めて", {}, human, false);
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    const coord = sessions(box.dir).find((r) => r.project?.role === "coordinator")!;
    assert.equal(coord.model, "coord-model");
    assert.equal(coord.effort, "high");
  } finally {
    box.cleanup();
  }
});

test("switching the coordinator takes effect at its next wake, with the ledger digest", async () => {
  const box = projectBox({}, { agents: ["claude", "codex"] });
  try {
    // The coordinator answers each message, so only new input has something to deliver.
    box.setResult('@casm {"kind":"reply","text":"了解"}');
    say(box.dir, "demo", "はじめて", {}, human, false);
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    const first = sessions(box.dir).filter((r) => r.project?.role === "coordinator");
    assert.equal(first.length, 1);
    assert.equal(first[0]!.agent, "claude");
    assert.equal(first[0]!.model, null);

    setCoordinator(box.dir, "demo", { agent: "codex", model: "gpt-x", effort: "low" }, "human");
    assert.equal(readConfig(box.dir, "demo").coordinator, "codex");
    assert.equal(kinds(box, "coordinator.configured").at(-1)?.model, "gpt-x");
    // Nothing starts until the hub has something to deliver.
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    assert.equal(sessions(box.dir).filter((r) => r.project?.role === "coordinator").length, 1);

    say(box.dir, "demo", "続けて", {}, human, false);
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    const coords = sessions(box.dir).filter((r) => r.project?.role === "coordinator");
    assert.equal(coords.length, 2);
    const next = coords.find((r) => r.casmId !== first[0]!.casmId)!;
    assert.deepEqual([next.agent, next.model, next.effort], ["codex", "gpt-x", "low"]);
    assert.match(next.prompt, /調整役の切り替え/);
    assert.match(next.prompt, /続けて/);
    const renewed = kinds(box, "coordinator.renewed").at(-1)!;
    assert.equal(renewed.reason, "switch");
    assert.equal(renewed.model, "gpt-x");

    // The same choice again does not start another session.
    say(box.dir, "demo", "もう一度", {}, human, false);
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    assert.equal(sessions(box.dir).filter((r) => r.project?.role === "coordinator").length, 2);
  } finally {
    box.cleanup();
  }
});

test("setCoordinator refuses an unknown agent, a malformed model and an unknown effort", () => {
  const box = projectBox();
  try {
    for (const choice of [
      { agent: "opencode" },
      { agent: "agy", model: "bad model; rm" },
      { agent: "codex", effort: "ultra-max" },
    ])
      assert.throws(() => setCoordinator(box.dir, "demo", choice, "human"), { exitCode: 2 });
    assert.equal(readConfig(box.dir, "demo").coordinator, "claude");
    setCoordinator(box.dir, "demo", { agent: "agy", model: "gemini-4-neon-medium" }, "human");
    setCoordinator(box.dir, "demo", { agent: "agy" }, "human");
    assert.equal(readConfig(box.dir, "demo").coordinatorModel, undefined);
  } finally {
    box.cleanup();
  }
});

for (const root of ["casm", "pedum"]) test("auto uses the " + root + " user router for allowed agents only, with project overrides first", async () => {
  const box = projectBox({}, { agents: ["claude", "codex"] });
  try {
    const dir = join(box.root, "config", root);
    mkdirSync(dir, { recursive: true });
    const env = {
      ...box.env,
      XDG_CONFIG_HOME: join(box.root, "config"),
      PEDUM_SELF: "claude:old",
      CASM_BOARD_ACCESS: "none",
      PEDUM_PROJECT_TAINTED: "1",
    };
    const config = readConfig(box.dir, "demo");
    const req = { kind: "impl", size: "S", title: "t" };
    assert.deepEqual(route(config, req, env), {
      by: "default",
      agent: "claude",
      model: null,
      effort: null,
      reason: "no router",
    });
    const log = join(box.root, "common.log");
    writeFileSync(
      join(dir, "router"),
      `#!/bin/sh
[ -z "$PEDUM_SELF$CASM_BOARD_ACCESS$PEDUM_PROJECT_TAINTED" ] || exit 1
IFS= read -r input
printf "%s" "$input" > "${log}"
echo '{"v":1,"agent":"codex"}'
`,
      { mode: 0o700 },
    );
    box.setResult("ok");
    requestAuto(box);
    await runHub(box.dir, env, hubOnce);
    await settle(box.dir);
    assert.equal(kinds(box, "thread.routed")[0]?.agent, "codex");
    assert.deepEqual(JSON.parse(readFileSync(log, "utf8")).agents, config.agents);
    const router = { command: script(box, "local", '{"v":1,"agent":"claude"}') };
    assert.deepEqual(route({ ...config, router }, req, env), {
      by: "router",
      agent: "claude",
      model: null,
      effort: null,
    });
    assert.deepEqual(route({ ...config, agents: ["claude"] }, req, env), {
      by: "default",
      agent: "claude",
      model: null,
      effort: null,
      reason: "router chose an agent outside the project's list",
    });
  } finally {
    box.cleanup();
  }
});

test("a writing request offers the router only agents that can write on this OS", () => {
  const box = projectBox({ FAKE_VERSION: "1.5.32" }, { agents: ["agy", "claude", "codex"] });
  try {
    const config = readConfig(box.dir, "demo");
    const req = { kind: "impl", size: "S", title: "t" };
    const log = join(box.root, "pick.log");
    const sent = () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const unsupported: typeof config = {
      ...config,
      agents: ["opencode", "claude", "codex"],
      router: { command: script(box, "pick", '{"v":1,"agent":"opencode"}\n') },
    };
    assert.deepEqual(route(unsupported, req, box.env, true, "darwin"), {
      by: "default",
      agent: "claude",
      model: null,
      effort: null,
      reason: "router chose an agent that cannot write here",
    });
    assert.deepEqual(sent().at(-1).agents, ["claude", "codex"]);
    // The default agent is also taken from the writers.
    assert.equal(
      (route({ ...unsupported, defaultAgent: "opencode" }, req, box.env, true, "darwin") as {
        agent: string;
      }).agent,
      "claude",
    );
    assert.deepEqual(route(unsupported, req, box.env, false, "darwin"), {
      by: "router",
      agent: "opencode",
      model: null,
      effort: null,
    });
    assert.deepEqual(sent().at(-1).agents, ["opencode", "claude", "codex"]);
    const router = { command: script(box, "pick", '{"v":1,"agent":"agy"}\n') };
    const newer = { ...box.env, FAKE_VERSION: "1.5.33" };
    route({ ...config, router }, req, newer, true, "darwin");
    assert.deepEqual(sent().at(-1).agents, ["agy", "claude", "codex"]);
    for (const [write, platform] of [
      [false, "darwin"],
      [true, "darwin"],
      [true, "linux"],
    ] as const) {
      assert.deepEqual(route({ ...config, router }, req, box.env, write, platform), {
        by: "router",
        agent: "agy",
        model: null,
        effort: null,
      });
      assert.deepEqual(sent().at(-1).agents, ["agy", "claude", "codex"]);
    }
    // claude-cloud writes on its own branch; grok's sandbox is unchecked everywhere.
    const calls = sent().length;
    assert.deepEqual(
      route({ ...config, router, agents: ["grok", "claude-cloud"] }, req, box.env, true, "linux"),
      {
        by: "default",
        agent: "claude-cloud",
        model: null,
        effort: null,
        reason: "router chose an agent outside the project's list",
      },
    );
    assert.deepEqual(sent().at(-1).agents, ["claude-cloud"]);
    // With no writer the router is not asked and the default agent stays (its start fails as before).
    assert.deepEqual(
      route({ ...config, router, agents: ["grok", "opencode"] }, req, box.env, true, "darwin"),
      {
        by: "default",
        agent: "grok",
        model: null,
        effort: null,
        reason: "no agent can write on darwin",
      },
    );
    assert.equal(sent().length, calls + 1);
  } finally {
    box.cleanup();
  }
});

test("the hub routes a worktree request among writers only", async () => {
  const box = projectBox({}, { agents: ["grok", "claude"] });
  try {
    configure(box, { router: { command: script(box, "router", '{"v":1,"agent":"claude"}\n') } });
    box.setResult("ok");
    const request = append(box.dir, "demo", {
      kind: "thread.requested",
      origin: "agent",
      thread: "coord",
      agent: "auto",
      title: "直す",
      brief: "直して",
      mode: "worktree",
      workKind: "impl",
      size: "S",
      tainted: false,
    });
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    const routed = kinds(box, "thread.routed").find((e) => e.about === request.seq)!;
    assert.equal(routed.agent, "claude");
    assert.equal(routed.by, "router");
    const input = JSON.parse(readFileSync(join(box.root, "router.log"), "utf8"));
    assert.deepEqual(input.agents, ["claude"]);
  } finally {
    box.cleanup();
  }
});
