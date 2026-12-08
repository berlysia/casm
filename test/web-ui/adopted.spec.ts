import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures.ts";
import { questions, review } from "./seed.ts";
import {
  append,
  archiveProject,
  initProject,
  readConfig,
  readEvents,
} from "../../src/project/store.ts";
import { proposeProject } from "../../src/project/web/proposals.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memoryDir } from "../../src/project/memory.ts";

const workspace = "/#/p/demo/t/" + questions;
const service = { running: true, generation: "first", updateAvailable: false };
const state = { staticHash: "initial", web: service, hub: service };
async function systemStream(page: Page, update = false) {
  await page.route("**/api/events", (route) =>
    route.fulfill({
      contentType: "text/event-stream",
      body:
        "retry: 600000\n\nevent: system\ndata: " +
        JSON.stringify(state) +
        "\n\n" +
        (update
          ? "event: system\ndata: " + JSON.stringify({ ...state, staticHash: "new" }) + "\n\n"
          : ""),
    }),
  );
}
test("one system stream spans routes and static updates wait for a safe reload", async ({
  page,
}) => {
  let streams = 0;
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === "/api/events") streams++;
  });
  await systemStream(page, true);
  await page.goto("/");
  await page.locator(".project-card").first().click();
  const box = page.getByRole("textbox", { name: "調整役への発言" });
  await box.dispatchEvent("compositionstart");
  const update = page.getByRole("button", { name: "新しい画面を読み込む（静的更新）" });
  await expect(update).toBeDisabled();
  await box.dispatchEvent("compositionend");
  await expect(update).toBeEnabled();
  expect(streams).toBe(1);
});
test("reload drafts carry both composers and reply targets and are consumed on workspace entry", async ({
  page,
  windowServer,
}) => {
  append(windowServer.dir, "demo", {
    kind: "post",
    origin: "agent",
    thread: questions,
    text: "配色を確認しました",
  });
  await systemStream(page, true);
  await page.goto(workspace);
  const main = page.locator(".pane-main"),
    sub = page.locator(".pane-sub");
  for (const [pane, text] of [
    [main, "調整役の下書き"],
    [sub, "スレッドの下書き"],
  ] as const) {
    await pane.getByRole("button", { name: "返信", exact: true }).first().click();
    await pane.locator("textarea").fill(text);
  }
  await Promise.all([
    page.waitForEvent("load"),
    page.getByRole("button", { name: "新しい画面を読み込む（静的更新）" }).click(),
  ]);
  await expect(main.locator("textarea")).toHaveValue("調整役の下書き");
  await expect(sub.locator("textarea")).toHaveValue("スレッドの下書き");
  await expect(page.getByRole("button", { name: "返信を解除" })).toHaveCount(2);
  expect(await page.evaluate(() => sessionStorage.getItem("casm.reloadDraft.demo"))).toBeNull();
});
test("system restarts require an operation-bound passkey and Web waits for a new generation", async ({
  enrolledPage: page,
}) => {
  await systemStream(page);
  await page.route("**/api/system/restart-challenge", async (route) => {
    expect(route.request().postDataJSON()).toEqual({ target: "web", generation: "first" });
    // Use a real challenge from the authenticated fixture so the browser signs it.
    const r = await page.request.post(`/api/p/demo/threads/${review}/close-challenge`, {
      data: { verdict: "discarded" },
      headers: { origin: new URL(page.url()).origin },
    });
    expect(r.ok()).toBe(true);
    await route.fulfill({ json: { ...(await r.json()), opId: "restart-web" } });
  });
  await page.route("**/api/system/restart", (route) => {
    expect(route.request().postDataJSON()).toMatchObject({
      opId: "restart-web",
      credential: { response: { signature: expect.any(String) } },
    });
    return route.fulfill({ json: { ok: true } });
  });
  let polls = 0;
  await page.route("**/api/system", (route) =>
    route.fulfill({
      json: { ...state, web: { ...service, generation: ++polls < 2 ? "first" : "second" } },
    }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: /^システム/ }).click();
  await Promise.all([
    page.waitForEvent("load"),
    page.getByRole("button", { name: "Web 再起動" }).click(),
  ]);
  expect(polls).toBeGreaterThanOrEqual(2);
});
test("the workspace page has panes, chat bubbles, a working line, undelivered marks and open-thread links", async ({
  page,
}) => {
  await page.goto(workspace);
  const main = page.locator(".pane-main");
  await expect(main.locator(".msg-right time").first()).toBeVisible();
  await expect(main.locator(".msg-left").first()).toBeVisible();
  await expect(page.locator(".pane-list .is-selected")).toHaveCount(1);
  await expect(main.getByRole("button", { name: "スレッドを開く" }).first()).toBeVisible();
  await main.locator("textarea").fill("未配達の発言");
  await main.getByRole("button", { name: "調整役に送る" }).click();
  await expect(main.locator(".msg-right").filter({ hasText: "未配達の発言" })).toContainText(
    "届け待ち",
  );
});
test("the page names actions instead of explaining them", async ({ page }) => {
  await page.goto(workspace);
  const send = page.getByRole("button", { name: "調整役に送る" });
  await expect(send).toHaveAttribute("title", "Ctrl+Enter / Cmd+Enter");
  await expect(page.locator("body")).not.toContainText("Ctrl+Enter / Cmd+Enter で送信");
  await expect(page.getByRole("button", { name: "スレッドに送る" })).toBeVisible();
});
test("memory and shelf drawers use scoped topic links and read file content by segment", async ({
  page,
  windowServer,
}) => {
  const root = memoryDir(windowServer.dir, "demo");
  mkdirSync(join(root, "topics"), { recursive: true });
  writeFileSync(join(root, "MEMORY.md"), "[配色](topics/colors.md)");
  writeFileSync(join(root, "topics", "colors.md"), "**青を使う**");
  await page.goto(workspace);
  await page.getByText("プロジェクトの記憶", { exact: true }).click();
  await page.getByRole("button", { name: "配色", exact: true }).click();
  await expect(page.locator(".drawer strong")).toHaveText("青を使う");
  await page.getByText("棚のファイル", { exact: true }).click();
  await page.getByRole("button", { name: review + "/notes.txt" }).click();
  await expect(page.locator(".drawer pre")).toContainText("確認メモ");
  await page.getByRole("button", { name: review + "/shots/palette.png" }).click();
  await expect(page.locator(".drawer")).toContainText(["", "バイナリファイル"]);
});
test("project actions bind passkeys to the project version or proposal and archive events lock the workspace", async ({
  enrolledPage: page,
  windowServer,
}) => {
  const { dir, repo } = windowServer;
  initProject(dir, { name: "sample", repo });
  const config = {
    repos: [repo],
    host: "localhost",
    httpsPort: 443,
    port: 0,
    owner: "owner@example.test",
    notify: { ntfy: null },
  };
  const proposal = proposeProject(dir, config, {
    name: "proposed",
    repo,
    from: "test",
    why: "調査",
  });
  await page.goto("/");
  await page.getByText("プロジェクト管理", { exact: true }).first().click();
  const check = page.waitForRequest("**/api/project-proposals/*/reject-challenge");
  await page.getByRole("button", { name: "却下（passkey）" }).click();
  expect((await check).url()).toContain(proposal.id);
  await expect(page.getByRole("button", { name: "却下（passkey）" })).toHaveCount(0);
  const row = page
    .locator(".panel")
    .filter({ has: page.getByRole("link", { name: "sample", exact: true }) })
    .last();
  const version = readConfig(dir, "sample");
  const archive = page.waitForRequest("**/sample/archive-challenge");
  await row.getByRole("button", { name: "アーカイブ", exact: true }).click();
  expect((await archive).postDataJSON()).toMatchObject({
    projectId: version.projectId,
    revision: version.revision,
  });
  await expect(row.getByRole("button", { name: "復元" })).toBeVisible();
  await page.goto(workspace);
  await expect(page.getByText("接続中", { exact: true })).toBeVisible();
  archiveProject(dir, "demo", { assurance: "tty" });
  await expect(page.locator(".pane-main textarea")).toBeDisabled();
  await page.getByRole("button", { name: "復元", exact: true }).click();
  await expect(page.locator(".pane-main textarea")).toBeEnabled();
});
test("working conversations stream into a disclosure and provide interruption and scoped replies", async ({
  page,
  windowServer,
}) => {
  await page.route("**/threads/coord", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({ json: { ...data, view: { ...data.view, state: "working" } } });
  });
  await page.route("**/diagnostics", async (route) => {
    const data = await (await route.fetch()).json();
    data.coordinator.block = {
      kind: "working",
      action: "interrupt_coord",
      needsHuman: false,
      summary: "ターンを実行中です",
      resolution: "実行中のターンが終わると配達します。",
    };
    await route.fulfill({ json: data });
  });
  await page.route("**/threads/coord/live", (route) =>
    route.fulfill({
      contentType: "text/event-stream",
      body: 'retry: 600000\n\nevent: live\ndata: {"running":true,"steps":[{"id":"step","kind":"tool","state":"done","label":"読み取り"}],"text":"**進行中の応答**"}\n\n',
    }),
  );
  await page.goto(workspace);
  const main = page.locator(".pane-main");
  await main.getByText("作業ログ", { exact: true }).click();
  await expect(main.getByText("読み取り", { exact: true })).toBeVisible();
  await expect(main.locator(".working .msg-bubble strong")).toHaveText("進行中の応答");
  const event = main.locator("[data-seq]").filter({ hasText: "手元で確認しました" });
  const seq = Number(await event.getAttribute("data-seq"));
  await event.getByRole("button", { name: "返信" }).click();
  await main.locator("textarea").fill("割り込み");
  await main.getByRole("button", { name: "割り込んで送る" }).click();
  await expect
    .poll(() => readEvents(windowServer.dir, "demo").at(-1))
    .toMatchObject({ replyTo: seq, interrupt: true });
  await main.getByRole("button", { name: `返信元 #${seq}` }).click();
  await expect(main.locator(`[data-seq="${seq}"]`)).toHaveClass(/quote-highlight/);
});
test("thread review exposes its intermediate target ref and separates discard from the other closing verdicts", async ({
  page,
}) => {
  await page.goto("/#/p/demo/t/" + review);
  const pane = page.locator(".pane-sub");
  await pane.getByRole("tab", { name: "閉じる", exact: true }).click();
  await expect(pane.getByLabel("中間統合先", { exact: true })).toBeVisible();
  await expect(pane.getByRole("button", { name: "破棄（discarded）" })).toBeVisible();
  await expect(pane.getByRole("button", { name: /修正して採用/ })).toBeHidden();
  await pane.getByText("その他の結果で閉じる").click();
  await expect(pane.getByRole("button", { name: /修正して採用/ })).toBeVisible();
});
