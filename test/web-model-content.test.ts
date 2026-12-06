import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canMerge,
  diffCounts,
  diffFiles,
  patchFiles,
} from "../src/project/web/client/model/diff.ts";
import {
  HOME_HASH,
  parseHash,
  projectBase,
  projectHash,
  threadHash,
} from "../src/project/web/client/model/routes.ts";
import {
  chatTime,
  clip,
  formatTime,
  isMarkdownLinkAllowed,
} from "../src/project/web/client/model/text.ts";

test("home, project and thread hashes round-trip encoded segments", () => {
  const project = "調査 / café#";
  const threadId = "t/%# ?";
  assert.equal(HOME_HASH, "#/");
  assert.deepEqual(parseHash(HOME_HASH), { project: null, threadId: null });
  assert.equal(projectHash(project), "#/p/%E8%AA%BF%E6%9F%BB%20%2F%20caf%C3%A9%23");
  assert.equal(projectBase(project), "/api/p/%E8%AA%BF%E6%9F%BB%20%2F%20caf%C3%A9%23");
  assert.deepEqual(parseHash(projectHash(project)), { project, threadId: null });
  assert.equal(threadHash(project, threadId), `${projectHash(project)}/t/t%2F%25%23%20%3F`);
  assert.deepEqual(parseHash(threadHash(project, threadId)), { project, threadId });
});

test("hash parsing falls back to home or the project and preserves broken escapes per segment", () => {
  for (const hash of ["", "#", "#/p", "#/p//t/x", "#/unknown"]) {
    assert.deepEqual(parseHash(hash), { project: null, threadId: null }, hash);
  }
  for (const hash of ["#/p/demo/unknown/a", "#/p/demo/t", "#/p/demo/t/"]) {
    assert.deepEqual(parseHash(hash), { project: "demo", threadId: null }, hash);
  }
  assert.deepEqual(parseHash("#p/demo/t/%ZZ/extra"), { project: "demo", threadId: "%ZZ" });
  assert.deepEqual(parseHash("#/p/%E0%A4%A/t/t%2Fa"), { project: "%E0%A4%A", threadId: "t/a" });
});

test("diff stat preserves paths with pipes and excludes the summary line", () => {
  assert.deepEqual(
    diffFiles(" src/old|new.ts | 2 +-\n binary.png | Bin 2 -> 8 bytes\n 2 files changed\n"),
    [
      { path: "src/old|new.ts", stat: "2 +-" },
      { path: "binary.png", stat: "Bin 2 -> 8 bytes" },
    ],
  );
  assert.deepEqual(diffFiles(undefined), []);
});

test("patch splitting uses destination paths and preserves preamble, final newlines and truncated lines", () => {
  const patch = [
    "preamble",
    "diff --git a/old name b/new name",
    "--- a/old name",
    "+++ b/new name",
    "@@ -1 +1 @@",
    "-old",
    "+new",
    "diff --git ordinary",
    "+trunc",
  ].join("\n");
  const files = patchFiles(patch);
  assert.deepEqual(files, [
    { path: "", lines: ["preamble"] },
    {
      path: "new name",
      lines: [
        "diff --git a/old name b/new name",
        "--- a/old name",
        "+++ b/new name",
        "@@ -1 +1 @@",
        "-old",
        "+new",
      ],
    },
    { path: "ordinary", lines: ["diff --git ordinary", "+trunc"] },
  ]);
  assert.deepEqual(diffCounts(files[1]!.lines), { add: 1, del: 1 });
  assert.deepEqual(diffCounts(files[2]!.lines), { add: 1, del: 0 });
  assert.deepEqual(patchFiles("diff --git a/x b/x\n"), [
    { path: "x", lines: ["diff --git a/x b/x", ""] },
  ]);
  assert.deepEqual(patchFiles(null), [{ path: "", lines: [""] }]);
});

test("merge is offered only with a diff and outside working or done states", () => {
  const diff = { branch: "casm/f00dba55", files: "", patch: "", truncated: false };
  assert.equal(canMerge({ state: "review_ready" }, null), false);
  assert.equal(canMerge({ state: "working" }, diff), false);
  assert.equal(canMerge({ state: "done" }, diff), false);
  assert.equal(canMerge({ state: "review_ready" }, diff), true);
  assert.equal(canMerge({ state: "failed" }, diff), true);
});

test("Markdown links require an absolute HTTP or HTTPS URL", () => {
  for (const href of [
    "http://example.test",
    " HTTPS://example.test/a?b#c ",
    "https://127.0.0.1:7417/",
  ]) {
    assert.equal(isMarkdownLinkAllowed(href), true, href);
  }
  for (const href of [
    null,
    "",
    "https://",
    "//example.test",
    "/relative",
    "relative",
    "#fragment",
    "mailto:user@example.test",
    "file:///tmp/readme",
    "data:text/plain,x",
    "javascript:void(0)",
  ]) {
    assert.equal(isMarkdownLinkAllowed(href), false, String(href));
  }
});

test("chat timestamps use the local date and omit it for today's messages", () => {
  const now = new Date(2026, 11, 7, 18);
  const earlier = new Date(2026, 11, 7, 15, 42).toISOString();
  const yesterday = new Date(2026, 11, 6, 15, 42).toISOString();
  assert.equal(formatTime(earlier), "12/07 15:42");
  assert.equal(chatTime(earlier, now), "15:42");
  assert.equal(chatTime(yesterday, now), "12/06 15:42");
  assert.equal(chatTime("invalid", now), "invalid");
  assert.equal(chatTime(null, now), "");
  assert.equal(clip("調整役", 2), "調整…");
  assert.equal(clip(null, 2), "");
});
