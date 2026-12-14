import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "./fixtures.ts";
import { questions } from "./seed.ts";

test("the coordinator and threads show agent and model; the coordinator switches with a passkey", async ({
  enrolledPage: page,
  windowServer,
}) => {
  await page.goto("/#/p/demo");
  const main = page.getByRole("region", { name: "調整役との会話" });
  const current = main.locator(".coord-model > summary");
  await expect(current).toContainText("codex · 既定のモデル");
  await expect(current).toContainText("effort 既定");

  await current.click();
  const form = main.locator(".coord-model-form");
  await form.getByLabel("エージェント").selectOption("agy");
  await form.getByLabel("モデル").selectOption("gemini-4-carbon-high");
  await form.getByLabel("effort").selectOption("high");
  await form.getByRole("button", { name: "切り替える" }).click();
  await expect(page.getByRole("status").and(page.locator("#status"))).toContainText(
    "調整役を agy · gemini-4-carbon-high · high に切り替えます",
  );
  // The running session keeps its model until the hub next wakes the coordinator.
  await expect(current).toContainText("次から agy · gemini-4-carbon-high · high");
  await expect(
    main.getByText(/調整役を agy · gemini-4-carbon-high · high に切り替えます/),
  ).toBeVisible();
  const saved = JSON.parse(
    readFileSync(join(windowServer.dir, "projects", "demo", "project.json"), "utf8"),
  );
  expect([saved.coordinator, saved.coordinatorModel, saved.coordinatorEffort]).toEqual([
    "agy",
    "gemini-4-carbon-high",
    "high",
  ]);

  await page.goto(`/#/p/demo/t/${questions}`);
  const pane = page.getByRole("region", { name: "スレッドの会話" });
  await expect(pane.locator(".pane-head .marks")).toContainText("codex · 既定のモデル");
});
