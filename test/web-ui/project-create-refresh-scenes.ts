// The repository field of the creation dialog with its reload button, at 1440px and 390px:
// ready, fetching, and after a failed fetch. Fixture data only, without contacting a hub.
import { expect, type Browser, type Locator } from "@playwright/test";
import { serveWorkspace, staticHash } from "./shot-fixture.ts";

const origin = "https://hub.test";
const service = { running: true, generation: "A", gitHead: null, updateAvailable: false };
const repos = ["/home/demo/workspace/my-app", "/home/demo/workspace/a-repository-with-a-long-name"];
const widths = [1440, 390] as const;
type State = "ready" | "fetching" | "failed";

// The button stays inside the row and beside the field, without covering it.
async function checkRow(dialog: Locator) {
  const select = await dialog.getByRole("combobox", { name: "リポジトリ" }).boundingBox();
  const button = await dialog.getByRole("button", { name: /^リポジトリの候補を/ }).boundingBox();
  const box = await dialog.boundingBox();
  if (!select || !button || !box) throw new Error("リポジトリ欄が見つかりません");
  expect(select.x + select.width).toBeLessThanOrEqual(button.x);
  expect(button.x + button.width).toBeLessThanOrEqual(box.x + box.width);
  expect(Math.abs(select.y + select.height / 2 - (button.y + button.height / 2))).toBeLessThan(2);
  expect(await dialog.evaluate((d) => d.scrollWidth <= d.clientWidth)).toBe(true);
}

async function capture(browser: Browser, width: number, state: State): Promise<Buffer> {
  const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme: "light" });
  try {
    await serveWorkspace(
      page,
      {
        "/api/system": { web: service, hub: service, staticHash },
        "/api/projects": [{ name: "notes", open: 1, threads: 2, cards: 0 }],
        "/api/projects/manage": {
          active: [],
          archived: [],
          proposals: [],
          repos,
          reposConfigured: true,
        },
        "/api/models": { agents: [] },
      },
      origin,
    );
    await page.goto(origin + "/#/");
    await page.getByRole("button", { name: "新しいプロジェクト" }).click();
    const dialog = page.getByRole("dialog", { name: "新しいプロジェクト" });
    await dialog.locator('[name="name"]').fill("my-app");
    const reload = dialog.getByRole("button", { name: "リポジトリの候補を再取得" });
    await expect(reload).toBeEnabled();
    const held = Promise.withResolvers<void>();
    if (state !== "ready") {
      await page.route("**/api/projects/manage", async (route) => {
        if (state === "fetching") await held.promise;
        await route.fulfill({ status: 500, json: { error: "repoRoots を読めませんでした" } });
      });
      await reload.click();
      if (state === "fetching")
        await expect(
          dialog.getByRole("button", { name: "リポジトリの候補を取得中…" }),
        ).toBeDisabled();
      else await expect(dialog.getByRole("alert")).toContainText("取得できませんでした");
    }
    await checkRow(dialog);
    const png = await dialog.screenshot({ animations: "disabled" });
    held.resolve();
    return png;
  } finally {
    await page.close();
  }
}

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const rows: { label: string; png: Buffer }[] = [];
  for (const width of widths)
    for (const state of ["ready", "fetching", "failed"] as const)
      rows.push({ label: `${width}px ${state}`, png: await capture(browser, width, state) });
  const sheet = await browser.newPage({ viewport: { width: 1520, height: 900 } });
  try {
    await sheet.setContent(
      "<style>body{margin:8px;display:grid;grid-template-columns:repeat(3,max-content);gap:12px;" +
        "align-items:start;background:#ddd;font:12px sans-serif}figure{margin:0}</style>" +
        rows
          .map(
            ({ label, png }) =>
              "<figure><figcaption>" +
              label +
              '</figcaption><img src="data:image/png;base64,' +
              png.toString("base64") +
              '"></figure>',
          )
          .join(""),
    );
    await sheet
      .locator("img")
      .evaluateAll((images) =>
        Promise.all(images.map((img) => (img as HTMLImageElement).decode())),
      );
    return await sheet.screenshot({ fullPage: true });
  } finally {
    await sheet.close();
  }
}
