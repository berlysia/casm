import { webStaticHash } from "../../src/project/runtime.ts";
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
const state = { staticHash: webStaticHash(), web: service, hub: service };
async function systemStream(page: Page, update?: Promise<void>) {
  let first = true;
  await page.route("**/api/events", async (route) => {
    const changed = first && update;
    first = false;
    if (changed) await changed;
    await route.fulfill({
      contentType: "text/event-stream",
      body:
        "retry: 600000\n\nevent: system\ndata: " +
        JSON.stringify(state) +
        "\n\n" +
        (changed
          ? "event: system\ndata: " + JSON.stringify({ ...state, staticHash: "new" }) + "\n\n"
          : ""),
    });
  });
}
test("one system stream spans routes and static updates wait for a safe reload", async ({
  page,
}) => {
  let streams = 0;
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === "/api/events") streams++;
  });
  const updateReady = Promise.withResolvers<void>();
  await systemStream(page, updateReady.promise);
  await page.goto("/");
  await page.getByRole("link", { name: "demo", exact: true }).click();
  const box = page.getByRole("textbox", { name: "調整役への発言" });
  await box.dispatchEvent("compositionstart");
  updateReady.resolve();
  const update = page.getByRole("button", { name: "新しい画面を読み込む（静的更新）" });
  await expect(update).toBeDisabled();
  expect(streams).toBe(1);
  const loaded = page.waitForEvent("load");
  await box.dispatchEvent("compositionend");
  await loaded;
  await expect(box).toBeVisible();
  await expect.poll(() => streams).toBe(2);
  await expect(update).toHaveCount(0);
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
  const updateReady = Promise.withResolvers<void>();
  await systemStream(page, updateReady.promise);
  await page.goto(workspace);
  const main = page.locator(".pane-main"),
    sub = page.locator(".pane-sub");
  for (const [pane, text] of [
    [main, "調整役の下書き"],
    [sub, "スレッドの下書き"],
  ] as const) {
    await pane.getByRole("button", { name: "返信", exact: true }).first().click();
    await pane.locator(".composer textarea").fill(text);
  }
  const loaded = page.waitForEvent("load");
  updateReady.resolve();
  await loaded;
  await expect(main.locator(".composer textarea")).toHaveValue("調整役の下書き");
  await expect(sub.locator(".composer textarea")).toHaveValue("スレッドの下書き");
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
  await main.locator(".composer textarea").fill("未配達の発言");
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
test("the memory and shelf drawer opens from the list, follows topic links and keeps its place in the URL", async ({
  page,
  windowServer,
}) => {
  const root = memoryDir(windowServer.dir, "demo");
  mkdirSync(join(root, "topics"), { recursive: true });
  writeFileSync(
    join(root, "MEMORY.md"),
    "- [colors](topics/colors.md) — 配色の決まり\n- [fonts](topics/fonts.md) — 書体\n",
  );
  writeFileSync(join(root, "topics", "colors.md"), "[書体](topics/fonts.md)も見る。**青を使う**");
  writeFileSync(join(root, "topics", "fonts.md"), "**Inter を使う**");
  await page.goto(workspace);
  const list = page.getByRole("region", { name: "スレッド一覧" });
  await list.getByRole("button", { name: /^記憶/ }).click();
  const drawer = page.getByRole("dialog", { name: "記憶とファイル" });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("tab", { name: /記憶/ })).toHaveAttribute("aria-selected", "true");
  await drawer.getByRole("button", { name: /colors\s*配色の決まり/ }).click();
  await expect(drawer.locator(".library-markdown strong")).toHaveText("青を使う");
  await expect(page).toHaveURL(/library=memory&item=colors/);
  await drawer.locator(".library-markdown").getByRole("button", { name: "書体" }).click();
  await expect(drawer.locator(".library-markdown strong")).toHaveText("Inter を使う");

  await drawer.getByRole("tab", { name: /ファイル一覧/ }).click();
  // Thread files stay folded under their thread and open as slides beside its conversation.
  await expect(drawer.locator(".library-item")).toHaveCount(0);
  await drawer.locator(".library-group-head").click();
  const slides = page.getByRole("dialog", { name: "保存済みのファイル" });
  await drawer.getByRole("button", { name: /^notes\.txt/ }).click();
  await expect(slides).toContainText("確認メモ");
  await page.keyboard.press("Escape");
  await expect(slides).toHaveCount(0);
  await drawer.getByLabel("パスやスレッド名で絞り込む").fill("palette");
  await expect(drawer.locator(".library-item")).toHaveCount(1);
  await drawer.getByRole("button", { name: /^shots\/palette\.png/ }).click();
  const image = slides.getByRole("img", { name: "shots/palette.png" });
  await expect
    .poll(() => image.evaluate((img) => (img as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);

  // A link straight to the file shows the slides without the drawer underneath.
  await page.reload();
  await expect(slides).toBeVisible();
  await expect(drawer).toBeHidden();
  await expect(page.getByRole("img", { name: "shots/palette.png" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(slides).toHaveCount(0);
  await expect(drawer).toBeHidden();
  await expect(page).not.toHaveURL(/library=/);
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
  const check = page.waitForRequest("**/api/project-proposals/*/reject-challenge");
  await page.getByRole("button", { name: "却下（passkey）" }).click();
  expect((await check).url()).toContain(proposal.id);
  await expect(page.getByRole("button", { name: "却下（passkey）" })).toHaveCount(0);
  const options = page.getByRole("button", { name: "sample のオプション" });
  const menu = page.getByRole("dialog", { name: "sample のオプション" });
  const version = readConfig(dir, "sample");
  const archive = async () => {
    await options.click();
    await menu.getByRole("button", { name: "アーカイブ", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "プロジェクトをアーカイブ" });
    const [request] = await Promise.all([
      page.waitForRequest("**/sample/archive-challenge"),
      dialog.getByRole("button", { name: "アーカイブ（passkey）" }).click(),
    ]);
    await expect(
      page.getByRole("region", { name: "アーカイブ済み" }).getByRole("link", { name: "sample" }),
    ).toBeVisible();
    return request.postDataJSON();
  };
  expect(await archive()).toMatchObject({
    projectId: version.projectId,
    revision: version.revision,
  });
  const archived = readConfig(dir, "sample");
  await options.click();
  await menu.getByRole("button", { name: "復元", exact: true }).click();
  const [restore] = await Promise.all([
    page.waitForRequest("**/sample/unarchive-challenge"),
    page.getByRole("button", { name: "復元（passkey）" }).click(),
  ]);
  expect(restore.postDataJSON()).toMatchObject({
    projectId: archived.projectId,
    revision: archived.revision,
  });
  await expect(page.getByRole("region", { name: "アーカイブ済み" })).toHaveCount(0);

  await archive();
  const toDelete = readConfig(dir, "sample");
  await options.click();
  await menu.getByRole("button", { name: "削除", exact: true }).click();
  const name = page.getByRole("textbox", { name: "削除するプロジェクト名" });
  const remove = page.getByRole("button", { name: "削除（passkey）" });
  await name.fill("demo");
  await expect(remove).toBeDisabled();
  await name.fill("sample");
  const [deleted] = await Promise.all([
    page.waitForRequest("**/sample/delete-challenge"),
    remove.click(),
  ]);
  expect(deleted.postDataJSON()).toMatchObject({
    projectId: toDelete.projectId,
    revision: toDelete.revision,
    confirmName: "sample",
  });
  await expect(options).toHaveCount(0);
  await expect(page.getByRole("link", { name: "sample", exact: true })).toHaveCount(0);
  await page.goto(workspace);
  await expect(page.getByText("接続中", { exact: true })).toBeVisible();
  archiveProject(dir, "demo", { assurance: "tty" });
  await expect(page.locator(".pane-main .composer textarea")).toBeDisabled();
  await page.locator(".pane-main").getByRole("button", { name: "復元", exact: true }).click();
  await expect(page.locator(".pane-main .composer textarea")).toBeEnabled();
});
test("working conversations stream into a disclosure and provide interruption and scoped replies", async ({
  page,
  windowServer,
}) => {
  await page.route("**/threads/coord\\?*", async (route) => {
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
  await expect(main.locator(".working-panel").getByText("読み取り", { exact: true })).toBeVisible();
  // The log opens over the conversation; close it before reaching the rows below.
  await main.getByText("作業ログ", { exact: true }).click();
  await expect(main.locator(".live-progress .msg-bubble strong")).toHaveText("進行中の応答");
  const event = main.locator("[data-seq]").filter({ hasText: "配色案" });
  const seq = Number(await event.getAttribute("data-seq"));
  await event.getByRole("button", { name: "返信" }).click();
  await main.locator(".composer textarea").fill("割り込み");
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
  await pane.getByRole("tab", { name: "採否・終了", exact: true }).click();
  await expect(pane.getByLabel("中間統合先", { exact: true })).toBeVisible();
  await expect(pane.getByRole("button", { name: "破棄（discarded）" })).toBeVisible();
  await expect(pane.getByRole("button", { name: /修正して採用/ })).toBeHidden();
  await pane.getByText("その他の結果で閉じる").click();
  await expect(pane.getByRole("button", { name: /修正して採用/ })).toBeVisible();
});
