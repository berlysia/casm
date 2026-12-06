import { append } from "../../src/project/store.ts";
import { acquireKeyedLock } from "../../src/state.ts";
import { expect, test } from "./fixtures.ts";
import { questions } from "./seed.ts";

const coord = "/api/p/demo/threads/coord";
const events = "**/api/p/demo/events";

test("opening and reconnecting the stream re-read the project without a changed event", async ({
  page,
  windowServer,
}) => {
  const releaseHub = acquireKeyedLock(windowServer.dir, "casm-hub");
  const initial = Promise.withResolvers<void>();
  const reconnect = Promise.withResolvers<void>();
  let connections = 0;
  try {
    await page.route(events, async (route) => {
      if (++connections === 1) {
        await initial.promise;
        // A valid stream that ends immediately triggers a quick native reconnect.
        await route.fulfill({
          contentType: "text/event-stream",
          body: "retry: 50\n\n",
        });
      } else {
        await reconnect.promise;
        await route.continue();
      }
    });
    await page.goto("/#/p/demo");
    const composer = page.getByRole("textbox", { name: "調整役への発言" });
    await composer.fill("再接続の間の下書き");
    const reread = page.waitForResponse((response) => new URL(response.url()).pathname === coord);
    initial.resolve();
    await reread;
    await expect(page.getByText("再接続中", { exact: true })).toBeVisible();

    const text = "切断中に記録された返事";
    append(windowServer.dir, "demo", { kind: "reply", origin: "agent", thread: "coord", text });
    await expect(page.getByText(text, { exact: true })).toHaveCount(0);
    reconnect.resolve();
    await expect(page.getByText(text, { exact: true })).toBeVisible({ timeout: 3000 });
    await expect(composer).toHaveValue("再接続の間の下書き");
  } finally {
    initial.resolve();
    reconnect.resolve();
    releaseHub();
  }
});

test("a stopped hub re-reads the inbox and conversations every five seconds without SSE", async ({
  page,
  windowServer,
}) => {
  await page.route(events, (route) => route.fulfill({ status: 204 }));
  await page.clock.install();
  await page.goto(`/#/p/demo/t/${questions}`);
  const notice = page.getByText("hub が止まっています", { exact: true });
  await expect(notice).toBeVisible();
  await expect(page.getByText("再接続中", { exact: true })).toBeVisible();
  const text = "hub 停止中に記録された返事";
  append(windowServer.dir, "demo", { kind: "post", origin: "agent", thread: questions, text });
  await page.clock.fastForward(5100);
  const thread = page.getByRole("region", { name: "スレッドの会話" });
  await expect(thread.getByText(text, { exact: true })).toBeVisible();

  const releaseHub = acquireKeyedLock(windowServer.dir, "casm-hub");
  try {
    await page.clock.fastForward(5100);
    await expect(notice).toBeHidden();
  } finally {
    releaseHub();
  }
});
