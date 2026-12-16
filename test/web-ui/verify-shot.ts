// The picture for `casm project verify --screenshot`: one PNG on stdout, logs on stderr.
// Run after build:web with node test/web-ui/verify-shot.ts > shot.png. No listening port is
// required. Firefox unless CASM_TEST_CHROMIUM is set, as in the specs that can run on both.
// Every *-scenes.ts beside this file takes part, in name order. To show another screen, add
// such a file that exports sceneSheet(browser), with fixture data only; this entry stays the
// same on every branch. Nothing to show is an error, because the hub needs a picture.
// Every scene runs, but the picture holds only the scenes the branch changed, or a stand-in
// scene when it changed only screen files: see verify-sheet.ts.
import { chromium, firefox, type Browser } from "@playwright/test";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { firefoxJapanese, japanesePages } from "./japanese-locale.ts";
import { changedScenes, joinSheets, type Sheet } from "./verify-sheet.ts";

type SceneModule = {
  sceneSheet: (browser: Browser) => Promise<Buffer>;
  // Optional: whole-size pictures to keep as separate PNG files, by file name.
  extraShots?: (browser: Browser) => Promise<Record<string, Buffer>>;
};

console.log = console.info = console.debug = console.error;

const dir = new URL("./", import.meta.url);
const names = (await readdir(dir)).filter((name) => name.endsWith("-scenes.ts")).toSorted();
if (names.length === 0)
  throw new Error("撮影する場面がありません。test/web-ui/<名前>-scenes.ts を追加してください");
const { changed, standIn } = changedScenes(fileURLToPath(dir), names);

const browser = japanesePages(
  process.env.CASM_TEST_CHROMIUM
    ? await chromium.launch()
    : await firefox.launch({
        ...firefoxJapanese,
        ...(process.env.FIREFOX_BIN && { executablePath: process.env.FIREFOX_BIN }),
      }),
);
// Separate PNG files that scenes ask to keep, written to CASM_VERIFY_EXTRA_DIR (default
// .tmp/verify-shots, which Git ignores). stdout still carries only the joined picture.
const extraDir = resolve(process.env.CASM_VERIFY_EXTRA_DIR ?? ".tmp/verify-shots");
let picture: Buffer;
try {
  const sheets: Sheet[] = [];
  for (const name of names) {
    const { sceneSheet, extraShots } = (await import(new URL(name, dir).href)) as SceneModule;
    const png = await sceneSheet(browser);
    for (const [file, data] of Object.entries((await extraShots?.(browser)) ?? {})) {
      const path = resolve(extraDir, basename(file));
      await mkdir(extraDir, { recursive: true });
      await writeFile(path, data);
      console.error(`別名で残した画像: ${path}（${data.length} バイト）`);
    }
    sheets.push({
      name,
      png,
      changed: changed.has(name),
      ...(name === standIn && { standIn: true }),
    });
    console.error(`撮影した場面: ${name}（${png.length} バイト）`);
  }
  const joined = await joinSheets(browser, sheets);
  if (joined.left.length > 0)
    console.error(
      "画像の上限に収まらず載せなかった、この作業ブランチで変えた場面: " + joined.left.join("、"),
    );
  console.error(
    `画像: ${joined.png.length} バイト、${joined.png.readUInt32BE(16)}×${joined.png.readUInt32BE(20)} px、` +
      `載せた場面 ${joined.shown.length}、変えていない場面 ${joined.unchanged.length}`,
  );
  picture = joined.png;
} finally {
  await browser.close();
}
process.stdout.write(picture);
