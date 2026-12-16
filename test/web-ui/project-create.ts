// After build:web, run with node test/web-ui/project-create.ts [--api] without a listener.
import { SoftAuthenticator } from "../soft-authenticator.ts";
import { expect, firefox } from "@playwright/test";
import { createServer } from "node:http";
import { join } from "node:path";
import { createWebHandler } from "../../src/project/web/server.ts";
import { createEnrollToken } from "../../src/project/web/credentials.ts";
import { readConfig } from "../../src/project/store.ts";
import { projectBox, webJson } from "../project-helpers.ts";
import { firefoxJapanese, japanesePages } from "./japanese-locale.ts";
import { serveWorkspace, shots, staticHash } from "./shot-fixture.ts";

const real = process.argv.includes("--api");
const browser = japanesePages(
  await firefox.launch({
    ...firefoxJapanese,
    ...(process.env.FIREFOX_BIN && { executablePath: process.env.FIREFOX_BIN }),
  }),
);
const origin = "https://hub.test";
const box = projectBox();
try {
  const page = await browser.newPage({
    viewport: { width: 1120, height: 820 },
    colorScheme: "light",
  });
  page.setDefaultTimeout(7000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const web = { running: true, generation: "A", gitHead: null, updateAvailable: false };
  const management = {
    active: [],
    archived: [],
    proposals: [],
    repos: ["/home/demo/workspace/my-app", "/home/demo/workspace/notes"],
    reposConfigured: true,
  };
  await serveWorkspace(
    page,
    {
      "/api/system": { web, hub: web, staticHash },
      "/api/projects": [{ name: "notes", open: 1, threads: 2, cards: 0 }],
      "/api/projects/manage": management,
      "/api/models": { agents: [] },
    },
    origin,
  );
  let lists = 0;
  if (real) {
    const server = createServer(
      await createWebHandler(
        box.dir,
        {
          host: "hub.test",
          owner: "owner",
          httpsPort: 443,
          port: 7417,
          notify: { ntfy: null },
          repos: [box.repo],
        },
        { env: box.env, listModels: async () => ({ models: [] }) },
      ),
    );
    await page.route("**/api/**", async (route) => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      if (path.endsWith("/events") || path === "/api/system") return route.fallback();
      if (path === "/api/projects") lists++;
      await route.fulfill({ json: await webJson(server, path, req.postDataJSON() ?? undefined) });
    });
    const token = createEnrollToken(box.dir);
    const auth = new SoftAuthenticator("hub.test", origin);
    const { challenge } = await webJson(server, "/api/enroll/options", { token });
    await webJson(server, "/api/enroll", { token, credential: auth.register(challenge) });
    await page.exposeFunction("signTestChallenge", (bytes: number[]) =>
      auth.assert(Buffer.from(bytes).toString("base64url")),
    );
    await page.addInitScript(() => {
      const sign = (
        window as Window &
          typeof globalThis & {
            signTestChallenge(bytes: number[]): Promise<ReturnType<SoftAuthenticator["assert"]>>;
          }
      ).signTestChallenge;
      Object.defineProperty(navigator.credentials, "get", {
        value: async ({ publicKey }: { publicKey: { challenge: ArrayBuffer } }) => {
          const { id, response } = await sign([...new Uint8Array(publicKey.challenge)]);
          const fields = Object.fromEntries(
            Object.entries(response).map(([key, value]) => [
              key,
              Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
                c.charCodeAt(0),
              ).buffer,
            ]),
          );
          return Object.create(PublicKeyCredential.prototype, {
            id: { value: id },
            response: {
              value: Object.setPrototypeOf(fields, AuthenticatorAssertionResponse.prototype),
            },
          });
        },
      });
    });
  }
  const dialog = page.getByRole("dialog", { name: "新しいプロジェクト" });
  const submit = dialog.getByRole("button", { name: "作成（passkey）" });
  async function open() {
    await page.goto(origin + "/#/");
    await page.getByRole("button", { name: "新しいプロジェクト" }).click();
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('[name="name"]')).toBeFocused();
  }
  async function shot(name: string) {
    expect(await dialog.evaluate((d) => d.scrollWidth <= d.clientWidth)).toBe(true);
    await page.screenshot({
      path: join(shots.pathname, "project-create-" + name + ".png"),
      animations: "disabled",
    });
  }
  await open();
  await dialog.locator('[name="name"]').fill("my-app");
  await dialog.locator('[name="coordinator"]').selectOption("codex");
  await dialog.locator("summary").click();
  await dialog.locator('[name="coordinatorModel"]').fill("gpt-5");
  await dialog.locator('[name="coordinatorEffort"]').selectOption("high");
  if (real) {
    const before = lists;
    await submit.click();
    await expect(page).toHaveURL(origin + "/#/p/my-app");
    expect(lists).toBeGreaterThan(before);
    expect(readConfig(box.dir, "my-app")).toMatchObject({
      coordinator: "codex",
      coordinatorModel: "gpt-5",
      coordinatorEffort: "high",
    });
  } else {
    await shot("details");
    await page.setViewportSize({ width: 390, height: 844 });
    await shot("mobile");
    await dialog.locator('[name="coordinator"]').selectOption("agy");
    await expect(dialog.locator('[name="coordinatorModel"]')).toHaveValue("");
    await expect(dialog.locator('[name="coordinatorEffort"]')).toHaveValue("");
    await page.setViewportSize({ width: 1120, height: 820 });
    management.repos = [];
    for (const configured of [true, false]) {
      management.reposConfigured = configured;
      await page.goto("about:blank");
      await open();
      await expect(dialog).toContainText(configured ? "シンボリックリンク" : "設定されていません");
      await expect(dialog).toContainText('"repoRoots": ["~/workspace"]');
      await expect(submit).toBeDisabled();
      if (configured) await shot("empty");
    }
  }
  expect(errors).toEqual([]);
  console.log(
    real ? "Firefox software passkey creation passed" : "Firefox creation dialog checks passed",
  );
} finally {
  await browser.close();
  box.cleanup();
}
