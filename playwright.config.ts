import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./test/web-ui",
  globalSetup: "./test/web-ui/global-setup.ts",
  outputDir: ".tmp/playwright",
  use: {
    browserName: "chromium",
    viewport: { width: 1440, height: 900 },
    ignoreHTTPSErrors: true,
    launchOptions: { args: ["--allow-insecure-localhost"] },
  },
});
