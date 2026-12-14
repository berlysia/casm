// The picture for `casm project verify --screenshot`: one PNG on stdout, logs on stderr.
// Run after build:web with node test/web-ui/verify-shot.ts > shot.png. No listening port is
// required. Firefox unless CASM_TEST_CHROMIUM is set, as in the specs that can run on both.
// Every *-scenes.ts beside this file takes part, in name order. To show another screen, add
// such a file that exports sceneSheet(browser), with fixture data only; this entry stays the
// same on every branch. Nothing to show is an error, because the hub needs a picture.
import { chromium, firefox, type Browser } from "@playwright/test";
import { readdir } from "node:fs/promises";

type SceneModule = { sceneSheet: (browser: Browser) => Promise<Buffer> };

console.log = console.info = console.debug = console.error;

const dir = new URL("./", import.meta.url);
const names = (await readdir(dir)).filter((name) => name.endsWith("-scenes.ts")).toSorted();
if (names.length === 0)
  throw new Error("撮影する場面がありません。test/web-ui/<名前>-scenes.ts を追加してください");

const browser = process.env.CASM_TEST_CHROMIUM
  ? await chromium.launch()
  : await firefox.launch({
      ...(process.env.FIREFOX_BIN && { executablePath: process.env.FIREFOX_BIN }),
    });
let picture: Buffer;
try {
  const sheets: Buffer[] = [];
  for (const name of names) {
    const { sceneSheet } = (await import(new URL(name, dir).href)) as SceneModule;
    sheets.push(await sceneSheet(browser));
    console.error("撮影した場面: " + name);
  }
  picture = sheets.length === 1 ? sheets[0]! : await stack(browser, sheets);
} finally {
  await browser.close();
}
process.stdout.write(picture);

// One above the other at one image pixel per CSS pixel, so the text stays readable.
async function stack(browser: Browser, sheets: Buffer[]): Promise<Buffer> {
  // A PNG keeps its width in bytes 16-19.
  const width = Math.max(...sheets.map((sheet) => sheet.readUInt32BE(16)));
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  const images = sheets.map(
    (sheet) => `<img src="data:image/png;base64,${sheet.toString("base64")}">`,
  );
  await page.setContent(
    `<!doctype html><style>body { margin: 0; } img { display: block; }</style>${images.join("")}`,
  );
  await page
    .locator("img")
    .evaluateAll((all) => Promise.all(all.map((image) => (image as HTMLImageElement).decode())));
  return page.screenshot({ fullPage: true });
}
