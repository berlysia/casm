// Test data and one picture for the autonomy policy form, for verify-shot.ts.
import { expect, type Browser, type Page } from "@playwright/test";
import type { AutonomyPolicy } from "../../src/project/store.ts";
import {
  base,
  origin,
  project,
  response,
  serveWorkspace,
  staticHash,
  thread,
} from "./shot-fixture.ts";

const secure = origin.replace("http:", "https:");
const sizes = [
  { width: 1440, height: 1000 },
  { width: 390, height: 1000 },
];
const policy: AutonomyPolicy = {
  spawnPolicy: "gate-tainted",
  autonomousSpawnLimit: 8,
  delivery: { mode: "manual", route: "pr" },
  coordinatorTurns: 10,
};

// The wake limit is edited but not saved, so the save button shows enabled.
async function openPolicy(page: Page) {
  const coord = thread("coord", "調整役", "idle");
  const service = { running: true, generation: "a", updateAvailable: false };
  const counts = { total: 0, ask: 0, stop: 0, delivery: 0 };
  await serveWorkspace(
    page,
    {
      "/api/system": { staticHash, web: service, hub: service },
      "/api/models": { agents: [] },
      [base + "/inbox"]: {
        threads: [coord],
        hub: service,
        replies: [],
        coordinator: { agent: "codex", model: null, effort: null },
      },
      [base + "/threads/coord"]: response(coord, []),
      [base + "/diagnostics"]: null,
      [base + "/files"]: { files: [] },
      [base + "/memory"]: { topics: [] },
      [base + "/decisions"]: { items: [], counts, cursor: 0 },
      [base + "/decisions/summary"]: { counts, cursor: 0 },
      [base + "/policy"]: policy,
    },
    secure,
  );
  await page.goto(secure + "/#/p/" + project + "/decisions/policy");
  const turns = page.getByRole("spinbutton", { name: "人の発言なしに調整役を起動できる回数の上限" });
  await expect(turns).toHaveValue("10");
  await turns.fill("20");
  const save = page.getByRole("button", { name: "passkey で変更を保存" });
  await expect(save).toBeEnabled();
  await expect(save).toBeInViewport({ ratio: 1 });
}

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const figures: string[] = [];
  for (const { width, height } of sizes) {
    const page = await browser.newPage({
      viewport: { width, height },
      colorScheme: "light",
      locale: "ja-JP",
      timezoneId: "Asia/Tokyo",
    });
    try {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await openPolicy(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      const shot = await page.screenshot({ animations: "disabled" });
      expect(errors).toEqual([]);
      figures.push(
        `<figure><figcaption>${width}px　自律ポリシー</figcaption>` +
          `<img src="data:image/png;base64,${shot.toString("base64")}"></figure>`,
      );
    } finally {
      await page.close();
    }
  }
  const total = sizes.reduce((sum, { width }) => sum + width + 16, 16);
  const sheet = await browser.newPage({ viewport: { width: total, height: 900 } });
  try {
    await sheet.setContent(
      `<!doctype html><style>
        body { display: flex; align-items: flex-start; gap: 16px; margin: 16px; background: #555; }
        figure { margin: 0; }
        figcaption { margin-bottom: 4px; color: #fff; font: 600 14px sans-serif; }
        img { display: block; }
      </style>${figures.join("")}`,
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
