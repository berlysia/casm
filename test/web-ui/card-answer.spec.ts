import { expect, test } from "./fixtures.ts";
import { questions } from "./seed.ts";

test("a failed answer is reported after switching away from the card", async ({
  enrolledPage: page,
}) => {
  const answer = "**/cards/*/answer";
  const release = Promise.withResolvers<void>();
  await page.route(answer, async (route) => {
    await release.promise;
    await route.fulfill({ status: 500, json: { error: "テスト用の回答エラー" } });
  });

  try {
    await page.goto(`/#/p/demo/t/${questions}`);
    const pane = page.getByRole("region", { name: "スレッドの会話" });
    const choice = pane.getByRole("button", { name: "1. 青（推奨）" });
    await Promise.all([page.waitForRequest(answer), choice.click()]);
    await page.getByRole("link", { name: /配色の変更/ }).click();
    await expect(pane.getByRole("heading", { name: "配色の変更" })).toBeVisible();
    await expect(pane.getByText("見出しの色は？", { exact: true })).toHaveCount(0);
  } finally {
    release.resolve();
  }
  await expect(page.getByRole("status").and(page.locator("#status"))).toContainText(
    "回答を送信できませんでした。テスト用の回答エラー",
  );
});
