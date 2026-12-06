import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./test/web-ui",
  outputDir: ".tmp/playwright",
  use: {
    browserName: "chromium",
    viewport: { width: 1440, height: 900 },
    ignoreHTTPSErrors: true,
    launchOptions: { args: ["--allow-insecure-localhost"] },
  },
});
