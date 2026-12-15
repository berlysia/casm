// Pictures for verify-shot.ts: the system menu's "通知" section in each state a phone can be in.
// The fixture origin is plain http, where browsers offer no push at all, so the scenes stand in
// for the service worker, PushManager and Notification before the page loads.
import { expect, type Browser, type Page } from "@playwright/test";
import { origin, response, serveWorkspace, staticHash, thread } from "./shot-fixture.ts";

const project = "casm-ui";
const base = "/api/p/" + project;
type Scene = "home-screen" | "off" | "on" | "denied";

const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1";

async function open(browser: Browser, width: number, scene: Scene): Promise<Page> {
  const page = await browser.newPage({
    viewport: { width, height: 844 },
    locale: "ja-JP",
    ...(scene === "home-screen" && { userAgent: IPHONE }),
  });
  await page.addInitScript((state: string) => {
    if (state === "home-screen") return;
    const subscription =
      state === "on"
        ? {
            endpoint: "https://web.push.apple.com/fixture",
            options: { applicationServerKey: new Uint8Array([4, 0, 0]).buffer },
            toJSON: () => ({
              endpoint: "https://web.push.apple.com/fixture",
              keys: { p256dh: "fixture", auth: "fixture" },
            }),
            unsubscribe: async () => true,
          }
        : null;
    const registration = {
      pushManager: {
        getSubscription: async () => subscription,
        subscribe: async () => subscription,
      },
    };
    Object.defineProperty(window, "PushManager", { value: Object });
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        getRegistration: async () => registration,
        register: async () => registration,
        ready: Promise.resolve(registration),
      },
    });
    Object.defineProperty(window, "Notification", {
      value: {
        permission: state === "on" ? "granted" : state === "denied" ? "denied" : "default",
        requestPermission: async () => "granted",
      },
    });
  }, scene);
  const coord = thread("coord", "調整役", "idle");
  const threads = [coord, thread("t-0be1d0c3", "通知を受け取れるようにする", "review_ready")];
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  await serveWorkspace(page, {
    "/api/system": { staticHash, web: service, hub: service },
    "/api/models": { agents: [] },
    "/api/push": { publicKey: "BAAA", devices: scene === "on" ? 1 : 0 },
    "/api/push/subscribe": { devices: 1 },
    [base + "/diagnostics"]: null,
    [base + "/files"]: { files: [] },
    [base + "/memory"]: { topics: [] },
    [base + "/decisions/summary"]: {
      counts: { total: 0, ask: 0, stop: 0, delivery: 0 },
      cursor: 0,
    },
    [base + "/inbox"]: {
      threads,
      hub: service,
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    ...Object.fromEntries(threads.map((t) => [base + "/threads/" + t.thread, response(t, [])])),
  });
  await page.goto(origin + "/#/p/" + project);
  return page;
}

const EXPECTED: Record<Scene, RegExp> = {
  "home-screen": /ホーム画面に追加/,
  off: /この端末で通知を受け取る/,
  on: /テスト通知/,
  denied: /通知が拒否されています/,
};

export async function scenePictures(browser: Browser): Promise<{ name: string; png: Buffer }[]> {
  const pictures: { name: string; png: Buffer }[] = [];
  const scenes: [Scene, number][] = [
    ["home-screen", 390],
    ["off", 390],
    ["on", 390],
    ["denied", 390],
    ["on", 1440],
  ];
  for (const [scene, width] of scenes) {
    const page = await open(browser, width, scene);
    try {
      await page.locator(".system-trigger").click();
      const menu = page.getByRole("dialog", { name: "システムと表示設定" });
      await expect(menu).toBeVisible();
      const section = menu.getByRole("region", { name: "通知" });
      await section.scrollIntoViewIfNeeded();
      await expect(section).toContainText(EXPECTED[scene]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      pictures.push({ name: `push-${scene}-${width}`, png: await menu.screenshot() });
    } finally {
      await page.close();
    }
  }
  return pictures;
}

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const pictures = await scenePictures(browser);
  const sheet = await browser.newPage({ viewport: { width: 1600, height: 844 } });
  try {
    await sheet.setContent(
      "<style>body{display:flex;flex-wrap:wrap;align-items:flex-start;gap:16px;margin:0;background:#555}</style>" +
        pictures
          .map(({ png }) => '<img src="data:image/png;base64,' + png.toString("base64") + '">')
          .join(""),
    );
    await sheet
      .locator("img")
      .evaluateAll((images) =>
        Promise.all(images.map((image) => (image as HTMLImageElement).decode())),
      );
    return await sheet.screenshot({ fullPage: true });
  } finally {
    await sheet.close();
  }
}
