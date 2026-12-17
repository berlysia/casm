import { append } from "../../src/project/store.ts";
import { expect, test } from "./fixtures.ts";
import { review } from "./seed.ts";
import { openStatusRuns } from "./shot-fixture.ts";

const project = "/#/p/demo";

test("an unregistered passkey leaves the question open", async ({ page }) => {
  await page.goto(project);
  const card = page
    .getByRole("region", { name: "調整役との会話" })
    .locator(".card")
    .filter({ hasText: "見出しの色は？" });
  const answer = card.getByRole("button", { name: "1. 青（推奨）" });
  await answer.click();
  await expect(page.locator("#status")).toContainText("登録用の URL");
  await expect(answer).toBeEnabled();
});

test("conversation links open working threads with delivery status, times and optional logs", async ({
  page,
  windowServer,
}) => {
  const thread = "t-0000000c";
  append(windowServer.dir, "demo", {
    kind: "thread.created",
    origin: "human",
    thread,
    title: "追加の確認",
  });
  append(windowServer.dir, "demo", {
    kind: "message",
    origin: "human",
    thread,
    text: "こちらも確認",
  });
  append(windowServer.dir, "demo", {
    kind: "progress",
    origin: "agent",
    thread,
    items: [{ text: "確認中", status: "doing" }],
  });
  await page.goto(project);
  const main = page.getByRole("region", { name: "調整役との会話" });
  await openStatusRuns(main);
  await main
    .getByRole("separator")
    .filter({ hasText: "スレッド作成　追加の確認" })
    .getByRole("button", { name: "追加の確認", exact: true })
    .click();
  const pane = page.getByRole("region", { name: "スレッドの会話" });
  await expect(pane.getByRole("heading", { name: "追加の確認" })).toBeVisible();
  const sent = pane.locator(".msg-right").filter({ hasText: "こちらも確認" });
  await expect(sent.locator("time")).toHaveAttribute("datetime", /\d{4}-/);
  await expect(sent.getByRole("note")).toHaveText(/届け待ち（.+）/);
  await expect(pane.locator(".working")).toContainText("作業中…");
  await expect(pane.locator(".progress-doing")).toContainText("確認中");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(pane.locator(".working-dots .dot").first()).toHaveCSS("animation-name", "none");
  await expect(pane.locator(".log-line")).toHaveCount(0);
  await pane.getByRole("checkbox", { name: "詳細ログを表示" }).check();
  await expect(pane.locator(".log-kind").filter({ hasText: "progress" })).toBeVisible();
  append(windowServer.dir, "demo", {
    kind: "thread.failed",
    origin: "hub",
    thread,
    reason: "テスト終了",
  });
  await page.getByRole("button", { name: "最新状態を再取得", exact: true }).click();
  await expect(pane.getByText("失敗しました", { exact: true })).toBeVisible();
  await expect(pane.getByRole("textbox")).toHaveCount(0);
});

test("a post that names a thread offers to open it, and status notices link the thread name", async ({
  page,
  windowServer,
}) => {
  append(windowServer.dir, "demo", {
    thread: "coord",
    origin: "agent",
    kind: "reply",
    text: `${review} の「配色の変更」を確認してください`,
  });
  await page.goto(project);
  const main = page.getByRole("region", { name: "調整役との会話" });
  const post = main.locator(".msg-left").filter({ hasText: "を確認してください" });
  await expect(post.locator(".open-mention")).toHaveCount(1);
  await openStatusRuns(main);
  const notice = main.getByRole("separator").filter({ hasText: "の検査 通過" });
  // The thread name is the notice's one way into the thread; the other button is its number.
  await expect(notice.locator("button:not(.post-link)")).toHaveCount(1);
  await expect(notice.locator("button.post-link")).toHaveCount(1);
  await expect(notice.getByRole("button", { name: "配色の変更", exact: true })).toBeVisible();
  // The id in the text opens the thread as well.
  await expect(post.locator("button.id-link")).toHaveText(review);
  await post.getByRole("button", { name: "スレッド「配色の変更」を開く", exact: true }).click();
  const pane = page.getByRole("region", { name: "スレッドの会話" });
  await expect(pane.getByRole("heading", { name: "配色の変更" })).toBeVisible();
});

test("Markdown keeps document structure and restricts link attributes", async ({
  page,
  windowServer,
}) => {
  append(windowServer.dir, "demo", {
    kind: "reply",
    origin: "agent",
    thread: "coord",
    text: "# 文書の見出し\n\n- 「**強調**」\n- *item*\n\n1. `code`\n\n> 引用\n\n```\nblock\n```\n\n| A | B |\n|---|---|\n| x | y |\n\n[参照](https://example.org/info) [相対](/private) <input value='削除'>",
  });
  await page.goto(project);
  const bubble = page.locator(".msg-left .msg-bubble").filter({ hasText: "文書の見出し" });
  for (const tag of ["h1", "ul", "ol", "strong", "em", "pre", "table", "blockquote", "code"]) {
    await expect(bubble.locator(tag).first()).toBeVisible();
  }
  const link = bubble.getByRole("link", { name: "参照" });
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  await expect(bubble.getByText("相対", { exact: true })).toBeVisible();
  await expect(bubble.getByRole("link")).toHaveCount(1);
  await expect(bubble.locator("input")).toHaveCount(0);
});

test("registration returns to the project list from the success screen", async ({
  enrolledPage,
}) => {
  await enrolledPage.getByRole("link", { name: "プロジェクト一覧へ戻る" }).click();
  await expect(enrolledPage.getByRole("heading", { name: "プロジェクト" })).toBeVisible();
});

test("a missing thread can appear on refresh without replacing the workspace", async ({
  page,
  windowServer,
}) => {
  let streams = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/p/demo/events") streams++;
  });
  const thread = "t-0000000c";
  await page.goto(project + "/t/" + thread);
  const pane = page.getByRole("region", { name: "スレッドの会話" });
  await expect(pane.getByText("スレッドを読み込めませんでした")).toBeVisible();
  const draft = page.getByRole("textbox", { name: "調整役への発言" });
  await draft.fill("編集中");
  append(windowServer.dir, "demo", {
    kind: "thread.created",
    origin: "human",
    thread,
    title: "新しいスレッド",
  });
  await page.getByRole("button", { name: "最新状態を再取得", exact: true }).click();
  await expect(pane.getByRole("heading", { name: "新しいスレッド" })).toBeVisible();
  await page
    .getByRole("region", { name: "スレッド一覧" })
    .getByRole("link", { name: /配色の変更/ })
    .click();
  await expect(pane.getByRole("heading", { name: "配色の変更" })).toBeVisible();
  await expect(draft).toHaveValue("編集中");
  expect(streams).toBe(1);
});
