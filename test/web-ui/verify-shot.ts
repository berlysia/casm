// The picture for `casm project verify --screenshot`: one PNG on stdout, logs on stderr.
// Run after build:web with node test/web-ui/verify-shot.ts > shot.png. No listening port is
// required. Firefox unless CASM_TEST_CHROMIUM is set, as in the specs that can run on both.
// Every *-scenes.ts beside this file takes part, in name order. To show another screen, add
// such a file that exports sceneSheet(browser), with fixture data only; this entry stays the
// same on every branch. Nothing to show is an error, because the hub needs a picture.
// Every scene runs, but the picture holds what fits the hub's limit: see verify-sheet.ts.
import { chromium, firefox, type Browser } from "@playwright/test";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { changedScenes, joinSheets, type Sheet } from "./verify-sheet.ts";

type SceneModule = { sceneSheet: (browser: Browser) => Promise<Buffer> };

console.log = console.info = console.debug = console.error;

const dir = new URL("./", import.meta.url);
const names = (await readdir(dir)).filter((name) => name.endsWith("-scenes.ts")).toSorted();
if (names.length === 0)
  throw new Error("撮影する場面がありません。test/web-ui/<名前>-scenes.ts を追加してください");
const changed = changedScenes(fileURLToPath(dir), names);

const browser = process.env.CASM_TEST_CHROMIUM
  ? await chromium.launch()
  : await firefox.launch({
      ...(process.env.FIREFOX_BIN && { executablePath: process.env.FIREFOX_BIN }),
    });
let picture: Buffer;
try {
  const sheets: Sheet[] = [];
  for (const name of names) {
    const { sceneSheet } = (await import(new URL(name, dir).href)) as SceneModule;
    const png = await sceneSheet(browser);
    sheets.push({ name, png, changed: changed.has(name) });
    console.error(`撮影した場面: ${name}（${png.length} バイト）`);
  }
  const joined = await joinSheets(browser, sheets);
  if (joined.left.length > 0)
    console.error("画像の上限に収まらず載せなかった場面: " + joined.left.join("、"));
  console.error(`画像: ${joined.png.length} バイト、${joined.shown.length} 場面`);
  picture = joined.png;
} finally {
  await browser.close();
}
process.stdout.write(picture);
