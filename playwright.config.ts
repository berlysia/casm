import { defineConfig, type PlaywrightTestProject } from "@playwright/test";

const projects: PlaywrightTestProject[] = [
  {
    name: "chromium",
    use: {
      browserName: "chromium",
      launchOptions: {
        // The HTTPS fixture listens on IPv4. Keep localhost as the WebAuthn RP ID.
        args: ["--allow-insecure-localhost", "--host-resolver-rules=MAP localhost 127.0.0.1"],
      },
    },
  },
];

if (process.env.CASM_RELEASE_UI === "1") {
  projects.push({
    name: "webkit-mobile",
    // mobile-zoom uses mouse.wheel, which mobile WebKit does not implement.
    testMatch: /\/(mobile-fit|page-overflow|thread-layout)\.spec\.ts$/,
    grep: /\b(?:320|375|390)(?:px|×)/,
    use: { browserName: "webkit", hasTouch: true, isMobile: true },
  });
}

export default defineConfig({
  testDir: "./test/web-ui",
  globalSetup: "./test/web-ui/global-setup.ts",
  outputDir: ".tmp/playwright",
  projects,
  use: {
    viewport: { width: 1440, height: 900 },
    // Japanese text falls back to Japanese glyphs, not to the en-US default's Chinese ones.
    locale: "ja-JP",
    ignoreHTTPSErrors: true,
  },
});
