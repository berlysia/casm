import { expect, test } from "@playwright/test";
import {
  base,
  event,
  response,
  serveWorkspace,
  shots,
  staticHash,
  thread,
  workspace,
} from "./shot-fixture.ts";

test.use({
  browserName: "firefox",
  launchOptions: process.env.FIREFOX_BIN ? { executablePath: process.env.FIREFOX_BIN } : {},
  colorScheme: "light",
  hasTouch: true,
  viewport: { width: 390, height: 844 },
});

const coord = thread("coord", "調整役", "idle");
const messages = Array.from({ length: 24 }, (_, index) =>
  event(index + 1, "message", {
    origin: "human",
    text: `項目 ${index + 1} の表示と操作を確認してください。`,
  }),
);
const code = "const viewport = { width: 390, initialScale: 1, minimumScale: 1, maximumScale: 1 };";
messages.push(
  event(25, "reply", {
    replyTo: 24,
    text: ["モバイル幅で入力欄とコードの表示を確認しました。", "", "```ts", code, "```"].join("\n"),
  }),
);
const service = { running: true, generation: "a", updateAvailable: false, gitHead: null };

test("mobile zoom is blocked while chat scrolling and input stay available", async ({ page }) => {
  // Firefox touch emulation can leave the host machine's maxTouchPoints at zero.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "maxTouchPoints", { value: 5 });
  });
  await serveWorkspace(page, {
    "/api/models": { agents: [] },
    "/api/system": { staticHash, web: service, hub: service },
    [base + "/inbox"]: {
      threads: [coord],
      replies: [],
      hub: { running: true },
      coordinator: { agent: "codex", model: null, effort: null },
    },
    [base + "/diagnostics"]: null,
    [base + "/files"]: { files: [] },
    [base + "/memory"]: { topics: [] },
    [base + "/threads/coord"]: response(coord, messages),
  });
  await page.goto(workspace);

  const main = page.locator(".pane-main");
  const composer = main.locator("textarea");
  const chat = main.locator(".chat-scroll");
  const block = chat.locator(".md pre");
  await expect(block).toContainText(code);
  const viewport = await page.locator('meta[name="viewport"]').getAttribute("content");
  expect(viewport?.split(",").map((part) => part.trim())).toEqual(
    expect.arrayContaining([
      "width=device-width",
      "initial-scale=1",
      "minimum-scale=1",
      "maximum-scale=1",
      "user-scalable=no",
      "interactive-widget=resizes-content",
    ]),
  );
  await expect(page.locator("html")).toHaveCSS("touch-action", "pan-x pan-y");

  // Firefox can check cancellation of WebKit's event names using synthetic DOM events.
  const canceled = await block.evaluate((el) => {
    return ["gesturestart", "gesturechange", "touchstart", "touchmove"].map((name) => {
      const options = { bubbles: true, cancelable: true };
      const input = name.startsWith("touch")
        ? new TouchEvent(name, { ...options, touches: [new Touch({ identifier: 1, target: el })] })
        : new Event(name, options);
      return !el.dispatchEvent(input);
    });
  });
  expect(canceled).toEqual([true, true, false, false]);

  await block.hover();
  await page.mouse.wheel(250, 0);
  await expect.poll(() => block.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);

  const before = await chat.evaluate((el) => el.scrollTop);
  expect(before).toBeGreaterThan(0);
  await chat.hover({ position: { x: 5, y: 25 } });
  await page.mouse.wheel(0, -240);
  await expect.poll(() => chat.evaluate((el) => el.scrollTop)).toBeLessThan(before);

  await composer.tap();
  await expect(composer).toBeFocused();
  await expect(composer).toHaveCSS("font-size", "16px");
  await composer.fill("入力欄が拡大せず、そのまま入力できます。");
  await expect(main.getByRole("button", { name: "調整役に送る" })).toBeEnabled();
  expect(await page.evaluate(() => window.visualViewport?.scale)).toBe(1);
  expect(
    await page.evaluate(() => {
      const root = document.scrollingElement!;
      return root.scrollWidth - root.clientWidth;
    }),
  ).toBe(0);

  if (process.env.CASM_CAPTURE_MOBILE_ZOOM_SHOT) {
    await chat.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await block.evaluate((el) => {
      el.scrollLeft = 0;
    });
    await page.screenshot({
      path: new URL("mobile-zoom-composer-390.png", shots).pathname,
      animations: "disabled",
      caret: "initial",
    });
  }
});
