// Compare the two examples in docs/project.md without contacting a hub.
import { expect, type Browser } from "@playwright/test";
import { serveWorkspace, staticHash } from "./shot-fixture.ts";

// The two scenes of docs/project.md. Each is taken twice from the same fixture: the dialog
// alone for the sheet below, and the whole 1120x820 page for the files in shots/.
async function captureScenes(
  browser: Browser,
  target: "dialog" | "page",
): Promise<Record<"details" | "empty", Buffer>> {
  const origin = "https://hub.test";
  const service = { running: true, generation: "A", gitHead: null, updateAvailable: false };
  const pictures = {} as Record<"details" | "empty", Buffer>;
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
      pictures[repos.length ? "details" : "empty"] = await (
        target === "dialog" ? dialog : page
      ).screenshot({ animations: "disabled" });
    } finally {
      await page.close();
    }
  }
  return pictures;
}

// Files for shots/project-create-details.png and project-create-empty.png, same composition
// and size as node test/web-ui/project-create.ts writes. verify-shot.ts saves them by name.
export async function extraShots(browser: Browser): Promise<Record<string, Buffer>> {
  const { details, empty } = await captureScenes(browser, "page");
  return { "project-create-details.png": details, "project-create-empty.png": empty };
}

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const { details, empty } = await captureScenes(browser, "dialog");
  const pictures = [details, empty].map((png) => png.toString("base64"));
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
