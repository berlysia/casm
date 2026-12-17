import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import {
  agyTerminals,
  expiryFailure,
  expiryReader,
  peerWarning,
  waitForExpiry,
} from "../docs/agy-expiry.ts";

function inspect(value: string | null) {
  const output: unknown[] = [];
  const process = { argv: ["node", "fake"], exitCode: -1 };
  runInNewContext(expiryReader, {
    process,
    require: () => ({
      readFileSync: () => {
        if (value === null) throw new Error("private-path");
        return value;
      },
    }),
    console: { log: (data: unknown) => output.push(data) },
  });
  return { status: process.exitCode, output };
}

test("expiry reader reports only time for agy StoredToken and direct OAuth JSON", () => {
  const expiry = "2026-12-17T18:12:00.123456789+09:00";
  const token = { access_token: "dummy", expiry };
  for (const data of [token, { token, unified: true, id_token_email: "private" }]) {
    assert.deepEqual(inspect(JSON.stringify(data)), { status: 0, output: [Date.parse(expiry)] });
  }
});

test("expiry failures distinguish the cause without exposing input or using unrelated dates", () => {
  const invalid = [
    null,
    "invalid dummy",
    JSON.stringify({ token: null, access_token: "dummy", expiry: "2026-12-17T09:00:00Z" }),
    JSON.stringify({ token: { access_token: "dummy" }, expiry: "2026-12-17T09:00:00Z" }),
    JSON.stringify({ token: { access_token: "dummy", expiry: "not a date" } }),
  ];
  for (const [index, input] of invalid.entries()) {
    assert.deepEqual(inspect(input), { status: 10 + index, output: [] });
    assert.doesNotMatch(expiryFailure(10 + index), /private|dummy/);
  }
  assert.equal(new Set(invalid.map((_, i) => expiryFailure(10 + i))).size, invalid.length);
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
