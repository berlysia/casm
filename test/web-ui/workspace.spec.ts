// CASM_TEST_CHROMIUM: included in the worktree host check (docs/verify-ui.md).
import type { Page } from "@playwright/test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { acquireKeyedLock } from "../../src/state.ts";
import { append, readEvents } from "../../src/project/store.ts";
import { expect, test } from "./fixtures.ts";
import { questions, review } from "./seed.ts";
import { openStatusRuns } from "./shot-fixture.ts";

const project = "/#/p/demo";
const threadPath = (id: string) => `${project}/t/${id}`;

async function holdPost(page: Page, path: string) {
  const release = Promise.withResolvers<void>();
  await page.route(path, async (route) => {
    await release.promise;
    await route.continue();
  });
  return release.resolve;
}

test("a direct link to the project list shows demo", async ({ page }) => {
  await page.goto("/#/");
  await expect(page.getByRole("heading", { name: "プロジェクト" })).toBeVisible();
  await expect(page.getByRole("link", { name: /demo/ })).toContainText("回答待ち 1 件");
});

test("a direct project link opens the coordinator with no thread selected", async ({ page }) => {
  await page.goto(project);
  await expect(page.getByRole("textbox", { name: "調整役への発言" })).toBeVisible();
  await expect(page.getByText("スレッドを選ぶ", { exact: true })).toBeVisible();
});

test("a direct thread link opens the named thread and its conversation", async ({ page }) => {
  await page.goto(threadPath(questions));
  const pane = page.getByRole("region", { name: "スレッドの会話" });
  await expect(pane.getByRole("heading", { name: "配色の相談" })).toBeVisible();
  await expect(pane.getByText("見出しの色は？", { exact: true })).toBeVisible();
});

test("each thread keeps its own draft when switching back and forth", async ({ page }) => {
  await page.goto(threadPath(questions));
  const composer = page.getByRole("textbox", { name: "スレッドへの発言" });
  const list = page.getByRole("region", { name: "スレッド一覧" });
  await composer.fill("相談の下書き");
  await list.getByRole("link", { name: /配色の変更/ }).click();
  await expect(composer).toHaveValue("");
  await composer.fill("変更の下書き");
  await list.getByRole("link", { name: /配色の相談/ }).click();
  await expect(composer).toHaveValue("相談の下書き");
  await list.getByRole("link", { name: /配色の変更/ }).click();
  await expect(composer).toHaveValue("変更の下書き");
});

test("both sends are recorded and appear in their respective conversations", async ({
  page,
  windowServer,
}) => {
  await page.goto(threadPath(questions));
  for (const [paneName, recipient, id, text] of [
    ["調整役との会話", "調整役", "coord", "全体を確認してください"],
    ["スレッドの会話", "スレッド", questions, "青で進めてください"],
  ] as const) {
    const pane = page.getByRole("region", { name: paneName });
    await pane.getByRole("textbox", { name: `${recipient}への発言`, exact: true }).fill(text);
    await pane.getByRole("button", { name: `${recipient}に送る` }).click();
    await expect
      .poll(() =>
        readEvents(windowServer.dir, "demo").some(
          (e) => e.kind === "message" && e.thread === id && e.origin === "human" && e.text === text,
        ),
      )
      .toBe(true);
    await expect(pane.getByText(text, { exact: true })).toBeVisible();
  }
  await page.reload();
  await expect(
    page
      .getByRole("region", { name: "調整役との会話" })
      .getByText("全体を確認してください", { exact: true }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("region", { name: "スレッドの会話" })
      .getByText("青で進めてください", { exact: true }),
  ).toBeVisible();
});

test("a registered passkey answers the recommended choice after the POST returns", async ({
  enrolledPage: page,
  windowServer,
}) => {
  const answer = "**/cards/*/answer";
  const release = await holdPost(page, answer);
  await page.goto(project);
  const main = page.getByRole("region", { name: "調整役との会話" });
  const card = main.locator(".card").filter({ hasText: "見出しの色は？" });
  const choice = card.getByRole("button", { name: "1. 青（推奨）" });
  try {
    await expect(card.getByRole("button", { name: "2. 白" })).toBeVisible();
    await Promise.all([page.waitForRequest(answer), choice.click()]);
    await expect(card.getByRole("button", { name: "回答中…" })).toBeDisabled();
    await expect(card.getByText(/回答済み/)).toHaveCount(0);
  } finally {
    release();
  }
  await expect(card.getByText(/回答済み\s+1\. 青/)).toBeVisible();
  await expect(main.locator(".msg-answer").filter({ hasText: "見出しの色は？" })).toContainText(
    "1. 青",
  );
  expect(
    readEvents(windowServer.dir, "demo").findLast((e) => e.kind === "card.answered"),
  ).toMatchObject({
    thread: questions,
    label: "青",
    assurance: "passkey",
  });
});

test("a registered passkey binds delivery to the displayed plan and leaves execution to the hub", async ({
  enrolledPage: page,
  windowServer,
}) => {
  const close = `**/api/p/demo/threads/${review}/close`;
  const release = await holdPost(page, close);
  await page.goto(threadPath(review));
  const pane = page.getByRole("region", { name: "スレッドの会話" });
  const pending = pane.getByText("確認待ち", { exact: true });
  const merge = pane.getByRole("button", { name: "main への取り込みを承認" });
  try {
    await expect(pending).toBeVisible();
    await pane.getByRole("tab", { name: "採否・終了", exact: true }).click();
    await pane.getByRole("button", { name: "納品案を確認", exact: true }).click();
    const plan = pane.getByRole("region", { name: "納品案" });
    await expect(plan.getByText("計画 ID", { exact: true })).toBeVisible();
    await expect(plan.getByText(/merge commit/).first()).toBeVisible();
    await Promise.all([page.waitForRequest(close), merge.click()]);
    const merging = pane.getByRole("button", { name: "統合中…" });
    await expect(merging).toBeDisabled();
    await expect(merging).toHaveAttribute("aria-busy", "true");
    await expect(pane.locator(".sub-head").getByText("統合処理中…", { exact: true })).toBeVisible();
    await expect(pane.getByText("完了", { exact: true })).toHaveCount(0);
    await expect(pane.getByText(/「採用（adopted）」で閉じました/)).toHaveCount(0);
  } finally {
    release();
  }
  await expect(page.getByText("納品案を承認しました。hub が処理します")).toBeVisible();
  const approval = readEvents(windowServer.dir, "demo").findLast(
    (e) => e.kind === "delivery.approved",
  );
  expect(approval).toMatchObject({
    thread: review,
    verdict: "adopted",
    assurance: "passkey",
    plan: { target: "main", method: "merge commit" },
  });
  expect(existsSync(join(windowServer.repo, "palette.txt"))).toBe(false);
});

test("the coordinator pane approves a thread's delivery plan without opening the thread", async ({
  enrolledPage: page,
  windowServer,
}) => {
  await page.goto(project);
  const main = page.getByRole("region", { name: "調整役との会話" });
  const card = main.locator(`[data-card="delivery:${review}"]`);
  await expect(card.getByText("納品の承認", { exact: true })).toBeVisible();
  await card.getByRole("button", { name: "納品案を確認", exact: true }).click();
  await expect(card.locator("pre")).toContainText("merge commit");
  await card.getByRole("button", { name: "main への取り込みを承認" }).click();
  await expect(page.getByText(/の納品案を承認しました。hub が処理します/)).toBeVisible();
  expect(
    readEvents(windowServer.dir, "demo").findLast((e) => e.kind === "delivery.approved"),
  ).toMatchObject({
    thread: review,
    verdict: "adopted",
    assurance: "passkey",
    plan: { target: "main", method: "merge commit" },
  });
  await expect(card.getByText("統合処理中…（納品中）", { exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: "統合中…" })).toBeDisabled();
  await expect(page).toHaveURL(new RegExp(`${project}$`));
});

test("Markdown keeps safe links and text, and the diff shows the verified change and screenshot", async ({
  page,
}) => {
  await page.goto(threadPath(review));
  const main = page.getByRole("region", { name: "調整役との会話" });
  await expect(main.locator("strong").filter({ hasText: "配色案" })).toBeVisible();
  await expect(main.getByRole("link", { name: "仕様書" })).toHaveAttribute(
    "href",
    "https://example.org/spec",
  );
  await expect(main.getByText("無効なリンク", { exact: true })).toBeVisible();
  await expect(main.getByRole("link", { name: "無効なリンク" })).toHaveCount(0);
  const pane = page.getByRole("region", { name: "スレッドの会話" });
  await expect(pane.getByText(/検査 通過\s+pnpm test/)).toBeVisible();
  await pane.getByRole("tab", { name: /^差分/ }).click();
  await expect(pane.locator(".d2h-code-line-ctn").filter({ hasText: "ocean blue" })).toBeVisible();
  // The diff tab has one way to finish: the merge box, not the chat tab's guide as well.
  await expect(pane.getByRole("button", { name: "変更差分を見る" })).toHaveCount(0);
  await expect(pane.getByRole("button", { name: "納品案を確認", exact: true })).toHaveCount(1);
  const shot = pane.getByRole("button", { name: "shots/palette.png" }).locator("img");
  await shot.scrollIntoViewIfNeeded();
  await expect(shot).toBeVisible();
  await expect
    .poll(() => shot.evaluate((img) => (img as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);
  // The shelf line in the thread's timeline opens the thread's shelf at that file.
  await pane.getByRole("tab", { name: /^会話/ }).click();
  await pane
    .locator(".sys-divider")
    .filter({ hasText: "shots/palette.png" })
    .getByRole("button", { name: "開く" })
    .click();
  const slides = page.getByRole("dialog", { name: "保存済みのファイル" });
  await expect(slides.getByRole("img", { name: "shots/palette.png" })).toBeVisible();
  for (const path of ["notes.txt", "shots/palette.png"]) {
    await expect(slides.getByRole("button", { name: path, exact: true })).toBeVisible();
  }
});

test("the conversation distinguishes a withdrawn question, an earlier answer and a proxy message", async ({
  page,
}) => {
  await page.goto(project);
  const main = page.getByRole("region", { name: "調整役との会話" });
  const withdrawn = main.locator(".card").filter({ hasText: "試作の色は？" });
  await expect(withdrawn.getByText("スレッドが質問を取り下げました")).toBeVisible();
  await expect(withdrawn.getByRole("button", { name: /推奨/ })).toHaveCount(0);
  await expect(main.locator(".msg-answer").filter({ hasText: "背景の色は？" })).toContainText(
    "2. 白",
  );
  await expect(main.locator(".msg").filter({ hasText: "手元で確認しました" })).toContainText(
    "外部エージェント（Codex）",
  );
});

test("the stopped hub notice offers recovery and the question button scrolls to the open card", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 680 });
  await page.goto(project);
  const main = page.getByRole("region", { name: "調整役との会話" });
  await expect(main.getByText("Hub が停止しています")).toBeVisible();
  await expect(main.getByRole("button", { name: "hub を起動する" })).toBeVisible();
  await openStatusRuns(main);
  await main
    .getByText("スレッド作成　配色の相談（codex）", { exact: true })
    .scrollIntoViewIfNeeded();
  const question = main.getByText("見出しの色は？", { exact: true });
  await expect(question).not.toBeInViewport();
  await main.getByRole("button", { name: "未回答の質問と納品の承認 2 件へ移動" }).click();
  await expect(question).toBeInViewport();
});

test("signed recovery buttons report completion after the workspace updates", async ({
  enrolledPage: page,
  windowServer,
}) => {
  append(windowServer.dir, "demo", { kind: "coordinator.failed", origin: "hub", reason: "test" });
  await page.goto(project);
  const status = page.locator("#status");
  const start = page.getByRole("button", { name: "hub を起動する" });
  const renew = page.getByRole("button", { name: "調整役を立て直す" });
  const startPath = "**/api/system/hub/start";
  const renewPath = "**/api/p/demo/coordinator/renew";
  const finish = Promise.withResolvers<void>();
  let releaseHub: (() => void) | undefined;
  try {
    await page.route(startPath, async (route) => {
      await finish.promise;
      releaseHub = acquireKeyedLock(windowServer.dir, "casm-hub");
      await route.fulfill({ json: { ok: true } });
    });
    const [request] = await Promise.all([page.waitForRequest(startPath), start.click()]);
    expect(request.postDataJSON().credential.response.signature).toBeTruthy();
    await expect(page.getByRole("button", { name: "起動中…", exact: true })).toBeDisabled();
    await expect(status).toContainText("hub の起動を待っています");
    finish.resolve();
    await expect(status).toContainText("hub が起動しました");
    await expect(start).toHaveCount(0);

    await page.route(renewPath, async (route) => {
      const casmId = "00000000-0000-4000-8000-000000000099";
      append(windowServer.dir, "demo", {
        kind: "coordinator.renewed",
        thread: "coord",
        origin: "human",
        casmId,
        reason: "human",
      });
      await route.fulfill({ json: { casmId } });
    });
    const [renewRequest] = await Promise.all([page.waitForRequest(renewPath), renew.click()]);
    expect(renewRequest.postDataJSON().credential.response.signature).toBeTruthy();
    await expect(status).toContainText("調整役を立て直しました");
    await expect(renew).toHaveCount(0);
  } finally {
    finish.resolve();
    releaseHub?.();
  }
});

test("the empty list points to project creation in the window", async ({ page }) => {
  await page.route("**/api/projects", (route) => route.fulfill({ json: [] }));
  await page.goto("/#/");
  await expect(page.getByText(/「新しいプロジェクト」から作成できます/)).toBeVisible();
  await page.getByRole("button", { name: "新しいプロジェクト" }).click();
  await expect(page.getByRole("dialog", { name: "新しいプロジェクト" })).toBeVisible();
});
