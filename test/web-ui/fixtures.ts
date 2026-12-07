import { test as base, expect } from "@playwright/test";
import type { Page } from "@playwright/test";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type WindowServer = { origin: string; token: string; dir: string; repo: string };
declare global {
  interface Window {
    reportCasmCspViolation(text: string): Promise<void>;
  }
}

export const test = base.extend<{ windowServer: WindowServer; enrolledPage: Page }>({
  windowServer: async ({ browserName }, use) => {
    const home = mkdtempSync(join(tmpdir(), `casm-web-${browserName}-`));
    const state = join(home, "state");
    const dir = join(state, "casm");
    const repo = join(home, "repo");
    const server = fork(new URL("./serve.ts", import.meta.url), [dir, repo], {
      execArgv: [],
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_STATE_HOME: state,
        XDG_CONFIG_HOME: join(home, "config"),
        XDG_DATA_HOME: join(home, "data"),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "casm-test",
        GIT_AUTHOR_EMAIL: "test@example.test",
        GIT_COMMITTER_NAME: "casm-test",
        GIT_COMMITTER_EMAIL: "test@example.test",
      },
    });
    const stopped = once(server, "exit");
    try {
      const [ready] = await Promise.race([
        once(server, "message"),
        stopped.then(([code, signal]) => {
          throw new Error(`Window server exited during startup (${code ?? signal})`);
        }),
      ]);
      await use({ origin: ready.origin, token: ready.token, dir, repo });
    } finally {
      if (server.connected) server.disconnect();
      await stopped;
      rmSync(home, { recursive: true, force: true });
    }
  },

  baseURL: async ({ windowServer }, use) => use(windowServer.origin),

  page: async ({ page }, use) => {
    const pageErrors: string[] = [];
    const violations: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    // Keep the list in the runner so enrollment and full page navigations cannot reset it.
    await page.exposeFunction("reportCasmCspViolation", (text: string) => {
      violations.push(text);
    });
    await page.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", (event) => {
        void window.reportCasmCspViolation(`${event.effectiveDirective}: ${event.blockedURI}`);
      });
    });
    await use(page);
    expect({ pageErrors, violations }).toEqual({ pageErrors: [], violations: [] });
  },

  enrolledPage: async ({ page, windowServer }, use) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    await page.goto(`/enroll#${windowServer.token}`);
    await page.getByRole("textbox").fill("テスト端末");
    await expect(page).toHaveURL(`${windowServer.origin}/enroll#${windowServer.token}`);
    expect(await page.evaluate(() => history.state)).toBeNull();
    await page.getByRole("button", { name: "passkey を作る" }).click();
    await expect(page.getByRole("heading", { name: "passkey の登録が完了しました" })).toBeVisible();
    await expect(page).toHaveURL(`${windowServer.origin}/`);
    await use(page);
    await cdp.detach();
  },
});

export { expect };
