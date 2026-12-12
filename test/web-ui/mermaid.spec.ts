import { build } from "esbuild";
import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { deriveThread } from "../../src/project/derive.ts";
import type { Event } from "../../src/project/types.ts";
import { expect, test } from "./fixtures.ts";

const origin = "https://casm.test";
const csp =
  "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
test.use({
  baseURL: origin,
  browserName: "firefox",
  launchOptions: { args: [] },
});

const chart =
  "flowchart LR\n A[受付] --> B{在庫あり？}\n B -->|はい| C[発送]\n B -->|いいえ| D[入荷待ち]";
const fence = (s: string) => "```mermaid\n" + s + "\n```";

// Keep the fixture's page error and CSP checks. Serve the built application
// in-process so Firefox needs neither a listening socket nor CDP enrollment.
async function chat(page: Page, text: string, workerScript?: string) {
  const events: Event[] = [
    {
      v: 1,
      seq: 1,
      at: "2026-01-01T00:00:00Z",
      kind: "reply",
      origin: "agent",
      thread: "coord",
      text,
    },
  ];
  const view = deriveThread(events, "coord", () => null);
  const requests: string[] = [];
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const path = url.pathname;
    requests.push(path);
    if (path === "/" || /^\/assets\/[\w.-]+$/.test(path)) {
      // Firefox does not intercept module requests originating inside a worker.
      // Inline the built worker imports only for this socket-free transport.
      if (path.startsWith("/assets/mermaid-worker-")) {
        const result = workerScript
          ? null
          : await build({
              entryPoints: [".web-dist/current" + path],
              bundle: true,
              format: "esm",
              write: false,
            });
        return route.fulfill({
          body: workerScript ?? result!.outputFiles[0]!.text,
          headers: { "content-security-policy": csp },
          contentType: "text/javascript",
        });
      }
      return route.fulfill({
        body: readFileSync(".web-dist/current" + (path === "/" ? "/index.html" : path)),
        headers: { "content-security-policy": csp },
        contentType:
          path === "/"
            ? "text/html; charset=utf-8"
            : path.endsWith(".js")
              ? "text/javascript"
              : "text/css",
      });
    }
    if (path === "/api/projects")
      return route.fulfill({ json: [{ name: "demo", cards: 0, open: 0, threads: 1 }] });
    if (path.endsWith("/inbox"))
      return route.fulfill({
        json: {
          replies: events,
          threads: [view],
          hub: { running: true },
          coordinator: { agent: "codex", model: null, effort: null },
        },
      });
    if (path.endsWith("/threads/coord"))
      return route.fulfill({
        json: { events, view, images: [], diff: null, verify: null, verifyCommand: null },
      });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto("/#/p/demo");
  return requests;
}

test("closed Mermaid fences render with the existing CSP", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  const requests = await chat(page, "**注文処理の流れ**\n\n" + fence(chart));
  const box = page.locator("figure.mermaid");
  const svg = box.locator("svg");
  await expect(svg).toContainText("在庫あり？");
  expect(requests.some((path) => path.includes("/mermaid-worker-"))).toBeTruthy();
  await expect(svg.locator("style, [style], a, foreignObject, script")).toHaveCount(0);
  expect(
    await svg.evaluate((el) =>
      [el, ...el.querySelectorAll("*")].some((item) =>
        [...item.attributes].some(
          (a) => /^(style|on|href)/i.test(a.name) || /url\s*\(/i.test(a.value),
        ),
      ),
    ),
  ).toBe(false);
  const fill = () =>
    svg
      .locator("text")
      .first()
      .evaluate((el) => getComputedStyle(el).fill);
  const light = await fill();
  if (process.env.MERMAID_SHOTS)
    await page.screenshot({ animations: "disabled", path: "shots/mermaid-desktop.png" });
  await page.evaluate(() =>
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text: string) => {
          document.body.dataset.copied = text;
        },
      },
    }),
  );
  await box.getByText("コピー", { exact: true }).click();
  await expect(page.locator("body")).toHaveAttribute("data-copied", chart);
  await box.getByText("原文").click();
  await expect(box.locator("code")).toHaveText(chart);
  await expect(svg).toBeHidden();
  await box.getByText("図", { exact: true }).click();
  await svg.click();
  await expect(box.getByText("幅に合わせる")).toBeVisible();
  if (process.env.MERMAID_SHOTS)
    await page.screenshot({ animations: "disabled", path: "shots/mermaid-expanded.png" });
  await box.getByText("幅に合わせる").click();
  await page.emulateMedia({ colorScheme: "dark" });
  await expect.poll(fill).not.toBe(light);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(svg).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  expect(await svg.evaluate((el) => el.getBoundingClientRect().right)).toBeLessThanOrEqual(390);
  if (process.env.MERMAID_SHOTS)
    await page.screenshot({ animations: "disabled", path: "shots/mermaid-mobile.png" });
  await box.getByText("拡大").click();
  expect(
    await box.locator(".mermaid-scroll").evaluate((el) => el.scrollWidth > el.clientWidth),
  ).toBe(true);
});

test("unclosed or unsafe blocks never load Pele", async ({ page }) => {
  const requests = await chat(
    page,
    [
      fence("graph TD\n A[<script>alert(1)</script>]"),
      fence('graph TD\n A --> B\n click A "https://evil.test"'),
      fence("x".repeat(6001)),
      "```mermaid\n" + chart,
    ].join("\n\n"),
  );
  await expect(page.locator(".md pre")).toHaveCount(4);
  expect(requests.some((p) => /\/(pele|mermaid-worker)-/.test(p))).toBe(false);
});
test("syntax errors preserve the source and do not block later diagrams", async ({ page }) => {
  await chat(
    page,
    fence("graph TD\n A -->") + "\n\n" + fence("sequenceDiagram\n Alice->>Bob: 確認"),
  );
  await expect(page.locator(".mermaid svg")).toContainText("確認");
  await expect(page.locator(".md > pre")).toHaveText("graph TD\n A -->");
});

test("invalid worker XML and timeouts leave code visible and release the queue", async ({
  page,
}) => {
  const payloads = [
    "<foreignObject><p>unsafe</p></foreignObject>",
    "<script>alert(1)</script>",
    '<path onload="alert(1)"/>',
    '<image href="https://evil.test/"/>',
    '<rect fill="url(#a)"/>',
    "<style>body{display:none}</style>",
    "<unknown/>",
    "<g>",
    null,
    "<text>safe</text>",
  ];
  const worker = `self.onmessage = ({data}) => {
    const content = ${JSON.stringify(payloads)}[Number(data)];
    if (content) self.postMessage('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40">' + content + '</svg>');
  }`;
  await chat(page, payloads.map((_, i) => fence(String(i))).join("\n\n"), worker);
  await expect(page.locator(".mermaid svg")).toHaveText("safe", { timeout: 12000 });
  await expect(page.locator(".md > pre")).toHaveCount(payloads.length - 1);
});
