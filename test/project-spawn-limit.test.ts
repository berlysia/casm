import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { processRequests } from "../src/project/coordinator.ts";
import { cardsOf, isOpen } from "../src/project/derive.ts";
import { unhandledRequests } from "../src/project/diagnostics.ts";
import { recordAnswer } from "../src/project/human.ts";
import { append, policyOf, readConfig, readEvents, setPolicy } from "../src/project/store.ts";
import { projectBox, settle } from "./project-helpers.ts";

function setup(t: TestContext, limit = 1) {
  const box = projectBox({}, { agents: ["claude", "claude-cloud"] });
  t.after(box.cleanup);
  box.setResult('@casm {"kind":"post","text":"ready"}');
  const { dir, env } = box;
  const config = () => readConfig(dir, "demo");
  const events = () => readEvents(dir, "demo");
  function configure(spawnPolicy: "auto" | "manual" | "gate-tainted") {
    const c = config();
    setPolicy(
      dir,
      "demo",
      { ...policyOf(c), spawnPolicy, autonomousSpawnLimit: limit },
      { assurance: "tty" },
      { ...c, policyRevision: c.policyRevision ?? 0 },
    );
  }
  configure("auto");
  const request = (title: string, agent = "claude", tainted = false) =>
    append(dir, "demo", {
      kind: "thread.requested",
      origin: "agent",
      thread: "coord",
      mode: "read-only",
      brief: "local",
      title,
      agent,
      tainted,
    }).seq;
  const run = async (only?: number) => {
    const count = await processRequests(dir, env, "demo", config(), undefined, undefined, only);
    if (count) await settle(dir);
    return count;
  };
  const open = () => [...cardsOf(events()).values()].filter(isOpen);
  const answer = (card: string, choice = "1") =>
    recordAnswer(dir, "demo", card, choice, { assurance: "tty" });
  return { request, run, open, answer, events, configure };
}

test("one answer opens the batch and allows exactly the displayed number of automatic starts", async (t) => {
  const { request, run, open, answer, events } = setup(t, 2);
  request("一");
  request("二");
  const a = request("調査");
  const b = request("修正");
  assert.equal(await run(), 2);
  assert.equal(await run(), 0);
  assert.equal(open().length, 1);
  const card = open()[0]!;
  assert.deepEqual(card.spawnRequests, [a, b]);
  assert.match(card.question, /調査.*修正.*あと 2 件まで/s);
  assert.deepEqual(unhandledRequests(events()).map((item) => item.cardId), [card.card, card.card]);
  answer(card.card);
  request("三");
  request("四");
  const next = request("五");
  assert.equal(await run(), 4);
  assert.deepEqual(open().map((c) => c.spawnRequests), [[next]]);
  const approved = events().filter((e) => e.spawnApproval !== undefined);
  assert.deepEqual(approved.map((e) => e.requestSeq), [a, b]);
  assert.equal(approved[0]!.spawnApproval, approved[1]!.spawnApproval);
  assert.equal(await run(), 0);
  assert.equal(await run(next), 0);
});

test("a single approval resets the limit, a refusal leaves it exhausted", async (t) => {
  const { request, run, open, answer, events } = setup(t);
  request("最初");
  const refused = request("断る");
  assert.equal(await run(), 1);
  answer(open()[0]!.card, "2");
  const single = request("次");
  assert.equal(await run(), 0);
  assert.ok(events().some((e) => e.kind === "thread.refused" && e.about === refused));
  assert.deepEqual(open()[0]!.spawnRequests, [single]);
  assert.match(open()[0]!.question, /あと 1 件まで/);
  answer(open()[0]!.card);
  request("自動");
  const last = request("上限");
  assert.equal(await run(), 2);
  assert.deepEqual(open()[0]!.spawnRequests, [last]);
});

test("slot rechecks and late arrivals keep one open card and reject a stale answer", async (t) => {
  const { request, run, open, answer } = setup(t);
  const first = request("最初");
  const a = request("甲");
  const b = request("乙");
  assert.equal(await run(first), 1);
  assert.equal(await run(a), 0);
  const old = open()[0]!;
  assert.deepEqual(old.spawnRequests, [a, b]);
  const c = request("丙");
  assert.equal(await run(c), 0);
  assert.deepEqual(open().map((card) => card.spawnRequests), [[a, b, c]]);
  assert.throws(() => answer(old.card), /withdrawn/);
  assert.equal(await run(), 0);
});

test("manual, external material and cloud gates stay individual even at the limit", async (t) => {
  const { request, run, open, answer, configure } = setup(t);
  request("自動");
  assert.equal(await run(), 1);
  configure("manual");
  request("手動一");
  request("手動二");
  assert.equal(await run(), 0);
  configure("gate-tainted");
  request("資料", "claude", true);
  request("送信", "claude-cloud", true);
  const local = request("通常");
  assert.equal(await run(), 0);
  const gates = open();
  assert.equal(gates.length, 5);
  assert.match(gates[0]!.question, /手動/);
  assert.match(gates[1]!.question, /手動/);
  assert.match(gates[2]!.question, /外部の資料/);
  assert.match(gates[3]!.question, /cloud に送信/);
  assert.equal(gates[3]!.irreversible, true);
  assert.deepEqual(gates[4]!.spawnRequests, [local]);
  answer(gates[4]!.card);
  assert.equal(await run(), 1);
  assert.deepEqual(open(), gates.slice(0, 4));
  assert.equal(await run(), 0);
});

test("individual approval does not reset the budget and a stricter policy still gates a batch", async (t) => {
  const { request, run, open, answer, configure } = setup(t);
  request("自動");
  assert.equal(await run(), 1);
  configure("manual");
  request("手動");
  assert.equal(await run(), 0);
  answer(open()[0]!.card);
  configure("auto");
  const a = request("通常");
  const b = request("資料", "claude", true);
  assert.equal(await run(), 1);
  assert.deepEqual(open()[0]!.spawnRequests, [a, b]);
  configure("gate-tainted");
  answer(open()[0]!.card);
  assert.equal(await run(), 1);
  assert.equal(open().length, 1);
  assert.equal(open()[0]!.about, b);
  assert.match(open()[0]!.question, /外部の資料/);
  assert.equal(await run(), 0);
});
