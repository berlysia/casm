// The repository list of the creation dialog is not fetched again on window focus. The reload
// button beside the field picks up a repository added under repoRoots after the page opened.
import { expect, test, type Page } from "@playwright/test";
import { serveWorkspace, staticHash } from "./shot-fixture.ts";

const origin = "https://hub.test";
const service = { running: true, generation: "A", gitHead: null, updateAvailable: false };
const first = "/home/demo/workspace/my-app";
const added = "/home/demo/workspace/notes";
const management = (repos: string[]) => ({
  active: [],
  archived: [],
  proposals: [],
  repos,
  reposConfigured: true,
});

async function serve(page: Page) {
  await serveWorkspace(
    page,
    {
      "/api/system": { web: service, hub: service, staticHash },
      "/api/projects": [{ name: "notes", open: 1, threads: 2, cards: 0 }],
      "/api/models": { agents: [] },
    },
    origin,
  );
  // Each request waits for its own answer, so the test controls the pending and failed states.
  const answers: PromiseWithResolvers<{ status: number; json: unknown }>[] = [];
  let requests = 0;
  await page.route("**/api/projects/manage", async (route) => {
    requests++;
    const answer = Promise.withResolvers<{ status: number; json: unknown }>();
    answers.push(answer);
    await route.fulfill(await answer.promise);
  });
  const next = async (status: number, json: unknown) => {
    await expect.poll(() => answers.length).toBeGreaterThan(0);
    answers.shift()!.resolve({ status, json });
  };
  return { next, requests: () => requests };
}

test("the reload button fetches the repository list again, shows progress, and recovers from a failure", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const api = await serve(page);
  await page.goto(origin + "/#/");
  await api.next(200, management([]));
  await page.getByRole("button", { name: "新しいプロジェクト" }).click();
  const dialog = page.getByRole("dialog", { name: "新しいプロジェクト" });
  const repo = dialog.getByRole("combobox", { name: "リポジトリ" });
  const reload = dialog.getByRole("button", { name: "リポジトリの候補を再取得" });
  const submit = dialog.getByRole("button", { name: "作成（passkey）" });
  await expect(repo).toBeDisabled();
  await expect(submit).toBeDisabled();
  const before = api.requests();

  // A repository placed later: the request is pending until answered.
  await reload.click();
  const reloading = dialog.getByRole("button", { name: "リポジトリの候補を取得中…" });
  await expect(reloading).toBeDisabled();
  await expect(reloading).toHaveAttribute("aria-busy", "true");
  await expect(reloading).toContainText("取得中…");
  expect(api.requests()).toBe(before + 1);
  await api.next(200, management([first]));
  await expect(reload).toBeEnabled();
  await expect(repo).toBeEnabled();
  await expect(repo.locator("option")).toHaveText([first]);
  await expect(submit).toBeEnabled();

  // A failure keeps the list already shown and leaves the button usable for another try.
  await reload.click();
  await api.next(500, { error: "repoRoots を読めませんでした" });
  const alert = dialog.getByRole("alert");
  await expect(alert).toHaveText(
    "リポジトリの候補を取得できませんでした。repoRoots を読めませんでした",
  );
  await expect(repo.locator("option")).toHaveText([first]);
  await expect(reload).toBeEnabled();

  await reload.click();
  await expect(dialog.getByRole("button", { name: "リポジトリの候補を取得中…" })).toBeDisabled();
  await api.next(200, management([first, added]));
  await expect(repo.locator("option")).toHaveText([first, added]);
  await expect(alert).toHaveCount(0);
  expect(api.requests()).toBe(before + 3);
  expect(errors).toEqual([]);
});
