import { expect, test } from "@playwright/test";
import { origin, serveWorkspace, staticHash, shots } from "./shot-fixture.ts";

test("配信版の差を確認し、本人確認から再接続後まで更新を追跡する", async ({ page }) => {
  const secure = origin.replace("http:", "https:");
  const service = { running: true, generation: "a", gitHead: "52efad9", updateAvailable: false };
  const path = "/api/system/upgrade";
  const to = "cc321d41".repeat(5);
  const job = { to, state: "pending", phase: "build", opId: "test" };
  const responses: Record<string, unknown> = {
    "/api/projects": [],
    "/api/projects/manage": { active: [], archived: [] },
    "/api/system": { web: service, hub: service, staticHash },
    [path]: { job: null },
    [path + "-check"]: { to, behind: 7, needed: true, reason: "" },
    [path + "-challenge"]: {
      opId: job.opId,
      challenge: "AQ",
      rpId: "casm.local",
      allowCredentials: [{ id: "AQ", type: "public-key" }],
    },
  };
  await page.addInitScript(() => {
    Object.defineProperty(navigator.credentials, "get", {
      value: async () => {
        const bytes = new Uint8Array([1]).buffer;
        const assertion = Object.create(AuthenticatorAssertionResponse.prototype, {
          clientDataJSON: { value: bytes },
          authenticatorData: { value: bytes },
          signature: { value: bytes },
        });
        return Object.create(PublicKeyCredential.prototype, {
          id: { value: "AQ" },
          response: { value: assertion },
        });
      },
    });
  });
  await serveWorkspace(page, responses, secure);
  let posts = 0;
  await page.route("**" + path, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = route.request().postDataJSON();
    expect(body.opId).toBe(job.opId);
    expect(body.credential.id).toBe("AQ");
    posts++;
    responses[path] = { job };
    return route.fulfill({ json: { opId: job.opId } });
  });
  await page.goto(secure + "/#/");
  const menu = page.getByRole("dialog", { name: "システムと表示設定" });
  const capture = async (name: string) => {
    if (process.env.CASM_UPGRADE_SHOTS)
      await menu.screenshot({ path: new URL("upgrade-" + name + ".png", shots).pathname });
  };
  await page.locator(".system-trigger").click();
  await expect(menu.getByText(/7 コミット/)).toBeVisible();
  await capture("before");
  await menu.getByRole("button", { name: /main.*に更新/ }).click();
  await expect(menu.getByText(/Web のビルド中/)).toBeVisible();
  await expect(menu.getByRole("button", { name: "Web 再起動" })).toBeDisabled();
  await capture("pending");
  expect(posts).toBe(1);
  job.state = "done";
  service.gitHead = to.slice(0, 8);
  job.phase = "web";
  responses[path + "-check"] = { to, behind: 0, needed: false, reason: "" };
  await page.reload();
  await page.locator(".system-trigger").click();
  await expect(menu.getByText(/更新完了/)).toBeVisible();
  await expect(menu.getByText(/配信版は最新/)).toBeVisible();
  await capture("done");
  job.state = "failed";
  responses[path + "-check"] = {
    to,
    behind: null,
    needed: true,
    reason: "実行元に未コミットの変更があります",
  };
  await page.setViewportSize({ width: 360, height: 740 });
  await page.reload();
  await page.locator(".system-trigger").click();
  await expect(menu.getByText(/再起動に失敗/)).toBeVisible();
  await expect(menu.getByText(/差は不明/)).toBeVisible();
  await expect(menu.getByRole("button", { name: /main.*に更新/ })).toBeDisabled();
  await expect(menu.getByText(/未コミット/)).toBeVisible();
  await capture("failure");
});
