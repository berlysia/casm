import { expect, test, type Page } from "@playwright/test";
import {
  base,
  event,
  project,
  response,
  serveWorkspace,
  shots,
  staticHash,
  thread,
  workspace,
} from "./shot-fixture.ts";

const worker = thread("t-00000001", "表示の確認", "idle");
const said = base + "/say";
const sent = "記録しました（調整役へ配達待ち）";

async function openWorkspace(page: Page, working = false) {
  const messages = Array.from({ length: 24 }, (_, i) =>
    event(i + 1, "reply", { text: `項目 ${i + 1} の表示を確認しました。` }),
  );
  const coord = {
    ...thread("coord", "調整役", working ? "working" : "idle"),
    undelivered: working ? [event(25, "message", { origin: "human", text: "先に送った依頼" })] : [],
  };
  const service = { running: true, generation: "A", gitHead: null, updateAvailable: false };
  await serveWorkspace(page, {
    "/api/projects": [{ name: project, cards: 0, threads: 1, open: 1, outstanding: [] }],
    "/api/system": { staticHash, web: service, hub: service },
    "/api/models": { agents: [] },
    [base + "/inbox"]: {
      hub: { running: true },
      threads: [coord, worker],
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    [base + "/diagnostics"]: null,
    [base + "/decisions/summary"]: { counts: { total: 0, ask: 0, stop: 0, delivery: 0 } },
    [base + "/memory"]: { topics: [] },
    [base + "/files"]: { files: [] },
    [base + "/threads/" + worker.thread]: response(worker, []),
  });
  await page.route(
    (url) => url.pathname === base + "/threads/coord",
    (route) => route.fulfill({ json: response(coord, messages) }),
  );
  let nextSeq = 26;
  await page.route(
    (url) => url.pathname === said,
    async (route) => {
      const { text, interrupt } = route.request().postDataJSON();
      const seq = nextSeq++;
      messages.push(event(seq, "message", { origin: "human", text, interrupt }));
      await route.fulfill({ json: { seq } });
    },
  );
  await page.goto(workspace);
  const pane = page.getByRole("region", { name: "調整役との会話" });
  const box = pane.getByRole("textbox", { name: "調整役への発言" });
  const send = pane.getByRole("button", { name: "調整役に送る" });
  const status = page.getByRole("status");
  return { pane, box, send, status };
}

async function holdSend(page: Page, fail = false) {
  const release = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname === said,
    async (route) => {
      await release.promise;
      if (fail) await route.fulfill({ status: 500, json: { error: "送信を再試行してください" } });
      else await route.fallback();
    },
    { times: 1 },
  );
  return release.resolve;
}

for (const width of [1440, 390]) {
  test(`button and shortcut return focus to the coordinator composer at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const { pane, box, send, status } = await openWorkspace(page);
    const release = await holdSend(page);
    const first = "進捗を確認してください。";
    const second = "確認結果も共有してください。";
    await box.fill(first);
    await send.click();
    try {
      await expect(box).toBeDisabled();
    } finally {
      release();
    }
    await expect(status.filter({ hasText: sent })).toBeVisible();
    await expect(box).toBeFocused();
    await expect(box).toHaveValue("");

    await page.keyboard.insertText(second);
    await expect(box).toHaveValue(second);
    await page.keyboard.press(width === 390 ? "Meta+Enter" : "Control+Enter");
    await expect(pane.locator(".msg-right time")).toHaveCount(2);
    await expect(box).toBeFocused();
    await expect(box).toHaveValue("");
    await expect(box).toBeInViewport();
    expect(
      await page.evaluate(() => ({
        top: document.scrollingElement!.scrollTop,
        overflow: document.documentElement.scrollWidth - innerWidth,
      })),
    ).toEqual({ top: 0, overflow: 0 });
    await expect(pane.locator(".msg-right").last()).toBeInViewport();
    if (process.env.CASM_CAPTURE_SEND_FOCUS) {
      await page.screenshot({
        path: new URL(`coordinator-send-focus-${width}.png`, shots).pathname,
        animations: "disabled",
      });
    }
  });
}

test("a rejected send restores the draft and focus for retry", async ({ page }) => {
  const { box, send, status } = await openWorkspace(page);
  const release = await holdSend(page, true);
  const draft = "  再送する依頼  ";
  await box.fill(draft);
  await send.click();
  try {
    await expect(box).toBeDisabled();
  } finally {
    release();
  }
  await expect(status.filter({ hasText: "送信を再試行してください" })).toBeVisible();
  await expect(box).toHaveValue(draft);
  await expect(box).toBeFocused();
  await page.keyboard.press("Control+Enter");
  await expect(status.filter({ hasText: sent })).toBeVisible();
  await expect(box).toHaveValue("");
  await expect(box).toBeFocused();
});

test("interrupt sends return focus from both the composer and the status panel", async ({
  page,
}) => {
  const { pane, box } = await openWorkspace(page, true);
  const text = "割り込んで確認したい依頼";
  await box.fill(text);
  const direct = page.waitForRequest((req) => new URL(req.url()).pathname === said);
  await pane.getByRole("button", { name: "割り込んで送る", exact: true }).click();
  expect((await direct).postDataJSON()).toEqual({ text, interrupt: true });
  await expect(box).toBeFocused();
  await expect(box).toHaveValue("");

  const draft = "定型文の送信後も残す下書き";
  await page.keyboard.insertText(draft);
  await pane.locator(".delivery-notice summary").click();
  const preset = page.waitForRequest((req) => new URL(req.url()).pathname === said);
  await pane.getByRole("button", { name: "割り込んで今すぐ届ける" }).click();
  expect((await preset).postDataJSON()).toEqual({
    text: "届け待ちの内容を確認してください。",
    interrupt: true,
  });
  await expect(box).toBeFocused();
  await expect(box).toHaveValue(draft);
});

test("a completed send leaves focus in the desktop thread pane", async ({ page }) => {
  const { box, send, status } = await openWorkspace(page);
  const release = await holdSend(page);
  const threadBox = page.getByRole("textbox", { name: "スレッドへの発言" });
  await box.fill("スレッドを開く前に送る依頼");
  await send.click();
  try {
    await expect(box).toBeDisabled();
    await page.getByRole("link", { name: /表示の確認/ }).click();
    await threadBox.fill("移動先で編集中");
  } finally {
    release();
  }
  await expect(status.filter({ hasText: sent })).toBeVisible();
  await expect(box).toBeEnabled();
  await expect(threadBox).toBeFocused();
  await expect(threadBox).toHaveValue("移動先で編集中");
});

test("a completed send leaves the mobile thread list selected", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { box, send, status } = await openWorkspace(page);
  const release = await holdSend(page);
  const list = page.getByRole("tab", { name: /スレッド一覧/ });
  await box.fill("一覧へ移る前に送る依頼");
  await send.click();
  try {
    await expect(box).toBeDisabled();
    await list.click();
    await expect(list).toBeFocused();
  } finally {
    release();
  }
  await expect(status.filter({ hasText: sent })).toBeVisible();
  await expect(list).toHaveAttribute("aria-selected", "true");
  await expect(box).toBeHidden();
  const search = page.getByRole("searchbox", { name: "スレッドを検索" });
  await expect(search).toBeVisible();
  const back = page.getByRole("tab", { name: "調整役", exact: true });
  await back.click();
  await expect(box).toBeEnabled();
  await expect(box).not.toBeFocused();
});

test("a send can finish after leaving the workspace", async ({ page }) => {
  const { box, send } = await openWorkspace(page);
  const release = await holdSend(page);
  await box.fill("プロジェクト一覧へ戻る前に送る依頼");
  const completed = page.waitForResponse((res) => new URL(res.url()).pathname === said);
  await send.click();
  const projects = page.getByRole("heading", { name: "プロジェクト", exact: true });
  try {
    await expect(box).toBeDisabled();
    await page.getByRole("link", { name: "casm", exact: true }).click();
    await expect(projects).toBeVisible();
  } finally {
    release();
  }
  expect((await completed).ok()).toBe(true);
  await expect(projects).toBeVisible();
  await expect(box).toHaveCount(0);
});
