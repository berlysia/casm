import assert from "node:assert/strict";
import { Server } from "node:net";
import { test } from "node:test";
import { inSandbox, needs } from "./requirements.ts";

test("host mode overrides sandbox hints and the default is strict", () => {
  assert.equal(inSandbox({}), false);
  assert.equal(inSandbox({ CODEX_SANDBOX: "seatbelt" }), true);
  assert.equal(inSandbox({ CLAUDE_CODE_SANDBOX: "1" }), true);
  assert.equal(inSandbox({ SANDBOX_RUNTIME: "1" }), true);
  assert.equal(inSandbox({ SANDBOX_RUNTIME: "0" }), false);
  assert.equal(inSandbox({ CASM_TEST_ENV: "host", SANDBOX_RUNTIME: "1" }), false);
  assert.equal(inSandbox({ CASM_TEST_ENV: "host", CODEX_SANDBOX: "seatbelt" }), false);
});

test("invalid CASM_TEST_ENV values fail even when sandbox hints are present", () => {
  for (const value of ["", "sandobx", "HOST"]) {
    assert.throws(
      () => inSandbox({ CASM_TEST_ENV: value, SANDBOX_RUNTIME: "1" }),
      /CASM_TEST_ENV must be sandbox or host/,
    );
  }
});

test("only a denied capability in sandbox mode produces a skip", async (t) => {
  const previous = process.env.CASM_TEST_ENV;
  t.after(() => {
    if (previous === undefined) delete process.env.CASM_TEST_ENV;
    else process.env.CASM_TEST_ENV = previous;
  });
  let code = "EADDRINUSE";
  const probe = t.mock.method(Server.prototype, "listen", () => {
    throw Object.assign(new Error(code), { code });
  });
  process.env.CASM_TEST_ENV = "sandbox";
  await assert.rejects(needs("tcp-listen"), { code });
  code = "EPERM";
  assert.deepEqual(await needs("tcp-listen"), { skip: "needs tcp-listen" });
  process.env.CASM_TEST_ENV = "host";
  assert.deepEqual(await needs("tcp-listen"), { skip: false });
  assert.equal(probe.mock.callCount(), 2);
});
