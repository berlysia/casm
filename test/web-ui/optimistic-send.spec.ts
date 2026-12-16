import { append } from "../../src/project/store.ts";
import { expect, test } from "./fixtures.ts";
import { questions } from "./seed.ts";

const cases = [
  { recipient: "調整役", paneName: "調整役との会話", id: "coord", endpoint: "/say" },
  {
    recipient: "スレッド",
    paneName: "スレッドの会話",
    id: questions,
    endpoint: `/threads/${questions}/send`,
  },
] as const;

for (const { recipient, paneName, id, endpoint } of cases) {
  test(`${endpoint} shows a sending bubble until the recorded message arrives`, async ({
    page,
    windowServer,
  }) => {
    const text = "同じ本文でも別の発言";
    append(windowServer.dir, "demo", { kind: "message", origin: "human", thread: id, text });
    await page.route("**/api/p/demo/events", (route) => route.fulfill({ status: 204 }));
    const post = Promise.withResolvers<void>();
    const read = Promise.withResolvers<void>();
    let holdReads = false;
    await page.route(`**/api/p/demo${endpoint}`, async (route) => {
      await post.promise;
      await route.continue();
    });
    await page.route(`**/api/p/demo/threads/${id}\\?*`, async (route) => {
      if (holdReads) await read.promise;
      await route.continue();
    });

    await page.goto(`/#/p/demo/t/${questions}`);
    const pane = page.getByRole("region", { name: paneName });
    const box = pane.getByRole("textbox", { name: `${recipient}への発言`, exact: true });
    const messages = pane.locator(".msg-right").filter({ hasText: text });
    const sending = messages.getByRole("status");
    try {
      await expect(messages).toHaveCount(1);
      await box.fill(text);
      await pane.getByRole("button", { name: `${recipient}に送る` }).click();
      await expect(messages).toHaveCount(2);
      await expect(sending).toHaveText("送信中");
      await expect(box).toBeDisabled();
      await expect(box).toHaveValue("");

      holdReads = true;
      post.resolve();
      await expect(
        page.getByRole("status").filter({ hasText: `記録しました（${recipient}へ配達待ち）` }),
      ).toBeVisible();
      await expect(sending).toHaveCount(0);
      await expect(messages.last().getByRole("note")).toContainText("届け待ち");
    } finally {
      post.resolve();
      read.resolve();
    }
    await expect(sending).toHaveCount(0);
    await expect(messages).toHaveCount(2);
    await expect(messages.locator("time")).toHaveCount(2);
    await expect(box).toBeEnabled();
    await expect(box).toHaveValue("");
  });

  test(`${endpoint} rolls back a rejected send and restores its draft`, async ({ page }) => {
    const response = Promise.withResolvers<void>();
    let attempts = 0;
    await page.route(`**/api/p/demo${endpoint}`, async (route) => {
      attempts++;
      await response.promise;
      await route.fulfill({ status: 500, json: { error: "テスト用の送信エラー" } });
    });
    await page.goto(`/#/p/demo/t/${questions}`);
    const pane = page.getByRole("region", { name: paneName });
    const box = pane.getByRole("textbox", { name: `${recipient}への発言`, exact: true });
    const text = "送れなかった本文";
    const draft = `  ${text}  `;
    const message = pane.locator(".msg-right").filter({ hasText: text });
    try {
      await box.fill(draft);
      await box.press("Control+Enter");
      await expect(message.getByRole("status")).toHaveText("送信中");
      await expect(box).toHaveValue("");
    } finally {
      response.resolve();
    }
    await expect(
      page.getByRole("status").filter({ hasText: "テスト用の送信エラー" }),
    ).toContainText("送れなかった");
    await expect(box).toBeEnabled();
    await expect(box).toHaveValue(draft);
    await expect(message).toHaveCount(0);
    expect(attempts).toBe(1);
  });
}
