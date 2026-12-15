import assert from "node:assert/strict";
import { test } from "node:test";
import { eventBody } from "../src/project/body.ts";
import { send } from "../src/project/human.ts";
import { runHub } from "../src/project/hub.ts";
import { readEvents } from "../src/project/store.ts";
import type { Event } from "../src/project/store.ts";
import type { ThreadView } from "../src/project/derive.ts";
import { newThread, threadView } from "../src/project/thread.ts";
import { sessions } from "../src/run.ts";
import { human, hubOnce, projectBox, settle } from "./project-helpers.ts";

const THREAD = "t-0000000a";
function view(lastPost: string | null): ThreadView {
  return {
    thread: THREAD,
    title: "調査",
    state: "review_ready",
    branch: null,
    reason: null,
    lastPost,
    cards: [],
    casmId: "c",
    turns: 2,
    tainted: false,
    delivery: null,
  } as unknown as ThreadView;
}
const post = (seq: number, text: string, turn = 1): Event =>
  ({ seq, kind: "post", origin: "agent", thread: THREAD, turn, text }) as unknown as Event;
const report = (seq: number): Event =>
  ({
    seq,
    kind: "report",
    origin: "hub",
    thread: "coord",
    about: THREAD,
    state: "review_ready",
    casmId: "c",
    turn: 2,
  }) as unknown as Event;
function notice(posts: Event[], seq: number, before: Event[] = []): string {
  const all = [...before, ...posts].toSorted((a, b) => a.seq - b.seq);
  const event = report(seq);
  const last = posts.at(-1);
  return eventBody(
    event,
    new Map(),
    new Map([[THREAD, view(last ? String(last.text) : null)]]),
    [...all, event],
  ).text;
}
const quoted = (text: string) =>
  text
    .split("\n")
    .filter((line) => line.startsWith("> "))
    .map((line) => line.slice(2));

test("a notice quotes a post up to the protocol limit of 8000 characters", () => {
  const whole = "本文".repeat(1500) + "末尾の推奨";
  assert.ok(notice([post(1, whole)], 2).includes(`> 最後の post: ${whole}\n`));
  const long = "x".repeat(9000);
  const line = quoted(notice([post(1, long)], 2)).find((l) => l.startsWith("最後の post: "))!;
  assert.equal(line, `最後の post: ${"x".repeat(8000)}…`);
});

test("a notice quotes the posts of an earlier turn written after the last notice", () => {
  const body = notice(
    [post(3, "本体の結果", 1), post(4, "照合の結果", 2)],
    5,
    [post(1, "前の知らせに載った", 1), report(2)],
  );
  const lines = quoted(body);
  const earlier = lines.indexOf("前の post（seq 3）: 本体の結果");
  const latest = lines.indexOf("最後の post: 照合の結果");
  assert.ok(earlier !== -1 && latest !== -1 && earlier < latest, body);
  assert.ok(!body.includes("前の知らせに載った"));
});

test("over 24KB the newest posts stay and the dropped ones are named first", () => {
  // Each post is 6000 bytes in UTF-8: the latest and three earlier ones fit, the oldest does not.
  const posts = [1, 2, 3, 4, 5].map((seq) => post(seq, String(seq) + "あ".repeat(1999)));
  const lines = quoted(notice(posts, 6));
  const first = lines.findIndex((l) => l.startsWith("長さの上限"));
  assert.equal(lines[first], "長さの上限（24KB）で省いた前の post: seq 1（2000 字）");
  assert.deepEqual(
    lines.slice(first + 1, first + 5).map((l) => l.slice(0, l.indexOf(":"))),
    ["前の post（seq 2）", "前の post（seq 3）", "前の post（seq 4）", "最後の post"],
  );
  const one = quoted(notice([post(1, "い".repeat(8000)), post(2, "う".repeat(8000))], 3));
  assert.ok(one.includes("長さの上限（24KB）で省いた前の post: seq 1（8000 字）"));
  assert.ok(one.includes(`最後の post: ${"う".repeat(8000)}`));
});

const line = (value: object): string => `@casm ${JSON.stringify(value)}`;
test("a thread after another gets its state reason and every post", async () => {
  const box = projectBox();
  try {
    const open = async (after: string[]) => {
      const created = await newThread(box.dir, box.env, {
        project: "demo",
        agent: "claude",
        brief: "brief",
        origin: "human",
        after,
      });
      await settle(box.dir);
      return created;
    };
    const cycle = async () => {
      await runHub(box.dir, box.env, hubOnce);
      await settle(box.dir);
    };
    box.setResult(
      [
        line({ kind: "post", text: "設計案の本体" }),
        line({ kind: "state", state: "blocked", reason: "考え中" }),
      ].join("\n"),
    );
    const a = await open([]);
    const b = await open([a.thread]);
    box.setResult(
      [
        line({ kind: "post", text: "補足" }),
        line({ kind: "state", state: "review_ready", reason: "結果は最終回答にも書いた" }),
      ].join("\n"),
    );
    send(box.dir, "demo", a.thread, "続けて", {}, human, false);
    await cycle();
    assert.equal(threadView(box.dir, "demo", a.thread).state, "review_ready");
    box.setResult("ok");
    await cycle();
    assert.ok(sessions(box.dir).some((r) => r.casmId === b.casmId));
    const body = box.logs().at(-1)!.args.at(-1)!;
    assert.match(body, /^> 状態の理由: 結果は最終回答にも書いた$/m);
    const posts = readEvents(box.dir, "demo").filter((e) => e.kind === "post");
    assert.match(body, new RegExp(`^> 前の post（seq ${posts[0]!.seq}）: 設計案の本体$`, "m"));
    assert.match(body, /^> 最後の post: 補足$/m);
  } finally {
    box.cleanup();
  }
});
