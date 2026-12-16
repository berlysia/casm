// Compare the two examples in docs/project.md without contacting a hub.
import { expect, type Browser } from "@playwright/test";
import { serveWorkspace, staticHash } from "./shot-fixture.ts";

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const origin = "https://hub.test";
  const service = { running: true, generation: "A", gitHead: null, updateAvailable: false };
  const pictures: string[] = [];
  for (const repos of [["/home/demo/workspace/my-app", "/home/demo/workspace/notes"], []]) {
    const page = await browser.newPage({
      viewport: { width: 1120, height: 820 },
      colorScheme: "light",
    });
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
      const submit = dialog.getByRole("button", { name: "作成（passkey）" });
      if (repos.length) {
        await dialog.locator('[name="name"]').fill("my-app");
        await dialog.locator('[name="coordinator"]').selectOption("codex");
        await dialog.locator("summary").click();
        await dialog.locator('[name="coordinatorModel"]').fill("gpt-5");
        await dialog.locator('[name="coordinatorEffort"]').selectOption("high");
        await expect(submit).toBeEnabled();
      } else {
        await expect(dialog).toContainText('"repoRoots": ["~/workspace"]');
        await expect(submit).toBeDisabled();
      }
      pictures.push((await dialog.screenshot({ animations: "disabled" })).toString("base64"));
    } finally {
      await page.close();
    }
  }
  const sheet = await browser.newPage({ viewport: { width: 960, height: 820 } });
  try {
    await sheet.setContent(
      "<style>body{display:flex;align-items:start;gap:16px;background:#ddd}</style>" +
        pictures.map((data) => '<img src="data:image/png;base64,' + data + '">').join(""),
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
