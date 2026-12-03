import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { test } from "node:test";
import { threadMissingError } from "../src/open-codex.ts";
import { CODEX_FIXTURE, readCodexFixture, realMissingError } from "./codex-fixture.ts";

test("T4: the gone rule matches what the real daemon answered for a missing thread", () => {
  const id = "11111111-2222-3333-4444-555555555555";
  assert.deepEqual(threadMissingError(id), realMissingError(id));
});

test("T4: an archived thread still reads as a thread, so status stays live", () => {
  const archived = readCodexFixture().find((r) => r.case === "read-archived");
  assert.equal(archived?.threadStatus, "notLoaded");
  assert.equal(archived?.error, undefined);
});

test("T4: the fixture holds no user paths, names or real ids", () => {
  const text = readFileSync(CODEX_FIXTURE, "utf8");
  assert.doesNotMatch(text, /\/home\/|\/Users\//);
  const user = userInfo().username;
  if (user.length >= 3) assert.equal(text.includes(user), false);
  assert.equal(text.includes(hostname()), false);
  const uuids = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? [];
  for (const uuid of uuids) assert.match(uuid, /^00000000-0000-0000-0000-00000000000\d$/);
});
