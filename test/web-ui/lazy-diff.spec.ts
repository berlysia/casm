import { expect, test } from "./fixtures.ts";
import { review } from "./seed.ts";

test("the first diff waits for its JavaScript and loads its stylesheet before the overrides", async ({
  page,
}) => {
  const diffScript = /\/assets\/diff2html-[\w-]+\.js$/;
  const requests: string[] = [];
  const response = Promise.withResolvers<void>();
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (diffScript.test(path)) requests.push(path);
  });
  await page.route(diffScript, async (route) => {
    await response.promise;
    await route.continue();
  });
  await page.goto(`/#/p/demo/t/${review}`);
  const pane = page.getByRole("region", { name: "スレッドの会話" });
  const chat = pane.getByRole("tab", { name: "会話" });
  try {
    await expect(pane.getByRole("textbox")).toBeVisible();
    expect(requests).toEqual([]);
    await expect(page.locator("link#diff-css")).toHaveCount(0);
    const loading = page.waitForRequest(diffScript);
    await pane.getByRole("tab", { name: /差分/ }).click();
    await loading;
    await expect(pane).toHaveAttribute("aria-busy", "true");
    await expect(chat).toHaveAttribute("aria-selected", "true");
    await expect(pane.getByRole("textbox")).toBeVisible();
  } finally {
    response.resolve();
  }
  await expect(pane.locator(".d2h-code-line-ctn").filter({ hasText: "ocean blue" })).toBeVisible();
  await expect(page.locator("link#diff-css + link[data-diff-css]")).toHaveCount(1);
});
