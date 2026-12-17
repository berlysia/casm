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
  projectBase,
  projectHash,
  threadHash,
} from "../src/project/web/client/model/routes.ts";
import {
  chatTime,
  clip,
  formatTime,
  isMarkdownLinkAllowed,
  nameParts,
  phrases,
  splitIds,
  splitRefs,
} from "../src/project/web/client/model/text.ts";

test("thread and card ids are separated from the text around them", () => {
  assert.deepEqual(splitIds("「比較」（t-0123abcd）は c-12 を待つ"), [
    "「比較」（",
    "t-0123abcd",
    "）は ",
    "c-12",
    " を待つ",
  ]);
  for (const text of ["", "at-0123abcd", "t-0123abcdef", "pnpm-12", "t-short"])
    assert.deepEqual(splitIds(text), [text]);
});

const refs = (text: string) => splitRefs(text).filter((_, i) => i % 2 === 1);

test("a post's number in its text is a reference, beside thread and card ids", () => {
  assert.deepEqual(splitRefs("t-0123abcd は #18190 と c-12 を見る"), [
    "",
    "t-0123abcd",
    " は ",
    "#18190",
    " と ",
    "c-12",
    " を見る",
  ]);
  for (const [text, found] of [
    ["投稿中のコメント番号 #18190 なども", ["#18190"]],
    ["見た#18190。次は（#18191）", ["#18190", "#18191"]],
    ["#18190、#18191 の順", ["#18190", "#18191"]],
    // Short numbers are far more often something else, unless the text calls them a post.
    ["投稿 #42 と発言 #7、#8 のとおり", ["#42", "#7", "#8"]],
    ["返信（#120）", ["#120"]],
  ] as const)
    assert.deepEqual(refs(text), found, text);
  const long = "あ".repeat(50_000) + " #18190";
  assert.deepEqual(refs(long), ["#18190"]);
});

test("other uses of # in a post are not references", () => {
  for (const text of [
    "# 18190",
    "見出し #設計",
    "色は #333 と #1a2b3c と #1234ab",
    "#889 を取り込み",
    "PR #18190 を確認",
    "PR #1889、#1890 と #1891",
    "プルリクエスト #1889",
    "issue #1889",
    "Issues (#1889)",
    "berlysia/casm#1889",
    "https://example.org/a/#1889",
    "##1889",
    "#01889",
    "&#12354;",
    "#1889-fix",
    "#1889.5",
    "＃18190",
  ])
    assert.deepEqual(refs(text), [], text);
});

test("a project name wraps only after its separators", () => {
  assert.deepEqual(nameParts("customer-support-knowledge-base-renewal2"), [
    "customer-",
    "support-",
    "knowledge-",
    "base-",
    "renewal2",
  ]);
  assert.deepEqual(nameParts("my_app.v2/web-"), ["my_", "app.", "v2/", "web-"]);
  assert.deepEqual(nameParts("casmui"), ["casmui"]);
});

test("japanese text splits into phrases that keep their kana, brackets and ids", () => {
  assert.deepEqual(phrases("比較結果の整理と報告書の下書き"), [
    "比較",
    "結果の",
    "整理と",
    "報告書の",
    "下書き",
  ]);
  for (const text of ["比較結果の整理と報告書の下書き", "（作業中）", "t-0123abcd の確認", ""]) {
    assert.equal(phrases(text).join(""), text);
  }
  assert.ok(phrases("t-0123abcd の確認").some((part) => part.startsWith("t-0123abcd")));
  assert.ok(phrases("下書き（作業中）").every((part) => !part.endsWith("（")));
});

test("home, project and thread hashes encode their segments", () => {
  const project = "調査 / café#";
  const threadId = "t/%# ?";
  assert.equal(HOME_HASH, "#/");
  assert.equal(projectHash(project), "#/p/%E8%AA%BF%E6%9F%BB%20%2F%20caf%C3%A9%23");
  assert.equal(projectBase(project), "/api/p/%E8%AA%BF%E6%9F%BB%20%2F%20caf%C3%A9%23");
  assert.equal(threadHash(project, threadId), `${projectHash(project)}/t/t%2F%25%23%20%3F`);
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
