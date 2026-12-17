import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { ingestTurn } from "../src/project/ingest.ts";
import { check } from "../src/project/protocol.ts";
import { append, readEvents } from "../src/project/store.ts";
import { coordinatorRejection } from "../src/project/thread-state.ts";
import { requireRecord } from "../src/run.ts";
import { saveRecord } from "../src/state.ts";
import { parentRecord } from "./helpers.ts";
import { projectBox } from "./project-helpers.ts";

const line = (value: object) => "@casm " + JSON.stringify(value);
const named = { kind: "thread.new", work: "impl", agent: "codex", title: "調査", brief: "作業" };

function fixture(t: TestContext) {
  const box = projectBox();
  t.after(box.cleanup);
  const { dir } = box;
  const handle = parentRecord(dir, null);
  const coord = requireRecord(dir, handle);
  coord.project = { name: "demo", thread: "coord", role: "coordinator" };
  coord.nativeId = coord.casmId;
  coord.cwd = box.repo;
  append(dir, "demo", {
    kind: "thread.created",
    origin: "hub",
    thread: "coord",
    role: "coordinator",
    handle,
    casmId: coord.casmId,
  });
  saveRecord(dir, coord);
  const events = () => readEvents(dir, "demo");
  const target = events().at(-1)!.seq;
  return {
    events,
    // The rejections and requests this coordinator turn produced, without the hub's turn record.
    run(...protos: object[]) {
      assert.ok(ingestTurn(dir, coord, protos.map(line).join("\n"), "done", null, false).ok);
      return events().filter(
        (e) => e.seq > target && (e.kind === "protocol.rejected" || e.kind === "thread.requested"),
      );
    },
  };
}

test("a named agent needs a one-line reason, kept with the request", (t) => {
  const f = fixture(t);
  const [denied] = f.run(named);
  assert.equal(denied?.kind, "protocol.rejected");
  assert.equal(denied?.reason, "named agent needs routeReason");
  assert.match(coordinatorRejection(denied!), /routeReason/);
  assert.match(coordinatorRejection(denied!), /"agent":"auto"/);

  const [, requested] = f.run({ ...named, routeReason: "人が codex を指定" });
  assert.equal(requested?.kind, "thread.requested");
  assert.equal(requested?.routeReason, "人が codex を指定");
  assert.equal(requested?.agent, "codex");
});

test("the reason is one non-blank line of up to 200 characters", () => {
  for (const routeReason of ["", "  ", "一行目\n二行目", "長".repeat(201)])
    assert.equal(typeof check({ ...named, routeReason }, "coordinator"), "string");
  const ok = { ...named, routeReason: "長".repeat(200) };
  assert.deepEqual(check(ok, "coordinator"), ok);
  assert.equal(typeof check(ok, "thread"), "string");
});

test("auto requests, reviews and router-overridden models need no reason", (t) => {
  const f = fixture(t);
  const auto = { ...named, agent: "auto", work: "impl", size: "S" };
  const out = f.run(
    auto,
    { ...auto, work: "review", mode: "read-only" },
    { ...auto, model: "m", effort: "high" },
  );
  assert.deepEqual(
    out.map((e) => e.kind),
    ["thread.requested", "thread.requested", "thread.requested"],
  );
  assert.equal(
    out.some((e) => "routeReason" in e),
    false,
  );
  // A named request keeps the other checks ahead of the reason.
  const denied = f.run({ ...named, agent: "nobody" }).at(-1);
  assert.equal(denied?.reason, "agent not allowed");
});

test("a named request without a work kind returns correction instructions", (t) => {
  const f = fixture(t);
  for (const work of [undefined, "", " "]) {
    const result = f.run({ ...named, routeReason: "指定", work }).at(-1)!;
    assert.equal(result.kind, "protocol.rejected");
    assert.match(coordinatorRejection(result), /work/);
    assert.match(coordinatorRejection(result), /research/);
  }
});
