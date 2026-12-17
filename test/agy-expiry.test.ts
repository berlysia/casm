import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { agyTerminals, expiryReader, peerWarning, waitForExpiry } from "../docs/agy-expiry.ts";

test("expiry reader only reports the absolute time, including with a timezone offset", () => {
  const expiry = "2026-12-17T18:12:00.123456789+09:00";
  for (const value of [
    JSON.stringify({ access_token: "dummy", expiry }),
    JSON.stringify({ access_token: "dummy", expiry: "not a date" }),
    JSON.stringify({ expiry }),
    "invalid dummy",
  ]) {
    const output: unknown[] = [];
    const stop = new Error("stop");
    try {
      runInNewContext(expiryReader, {
        process: { argv: ["node", "fake"], exit: () => { throw stop; } },
        require: () => ({ readFileSync: () => value }),
        console: { log: (data: unknown) => output.push(data) },
      });
    } catch (e) {
      assert.equal(e, stop);
    }
    assert.deepEqual(output, value.includes("dummy") && value.includes(expiry) ? [Date.parse(expiry)] : []);
  }
});

test("agy peers show only terminal and PID, with a separate unknown state", () => {
  const peers = agyTerminals("  12 ttys003 /private path/agy\n  13 ?? agy\n14 console /bin/other-agy\n");
  assert.deepEqual(peers, ["PID 12 (ttys003)", "PID 13 (端末なし)"]);
  assert.match(peerWarning(peers)!, /ttys003/);
  assert.equal(peerWarning(agyTerminals("1 ?? /bin/ps")), null);
  for (const ps of ["", "malformed"]) assert.match(peerWarning(agyTerminals(ps))!, /確認できません/);
});

test("expiry wait displays remaining minutes and checks peers without a real delay", async () => {
  let time = 0;
  let polls = 0;
  const lines: string[] = [];
  const result = await waitForExpiry(
    61000,
    () => 61000,
    () => {
      polls++;
      return [];
    },
    () => time,
    async (ms) => {
      time += ms;
    },
    (message) => lines.push(message),
  );
  assert.equal(result, null);
  assert.equal(time, 61000);
  assert.equal(polls, 8);
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /あと2分/);
  assert.match(lines[1]!, /あと1分/);
});

test("unknown expiry, changed expiry or a peer blocks the next request", async () => {
  assert.match((await waitForExpiry(null, () => null))!, /期限を取得できません/);
  assert.match((await waitForExpiry(1, () => 2, () => []))!, /期限が変わった/);
  assert.match((await waitForExpiry(1, () => 1, () => null))!, /確認できません/);
  assert.match((await waitForExpiry(1, () => 1, () => ["PID 14 (ttys002)"]))!, /ttys002/);
});
