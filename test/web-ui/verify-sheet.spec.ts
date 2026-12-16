// The verify picture shows only the scenes the branch changed and stays within the height
// limit and the hub's limit for one PNG. Sheets of random pixels stand in for scenes, because
// they hardly compress.
import { expect, test, type Browser } from "@playwright/test";
import { FILE_BYTES } from "../../src/project/files.ts";
import { HEIGHT_LIMIT, joinSheets, type Sheet } from "./verify-sheet.ts";

test.use({
  browserName: process.env.CASM_TEST_CHROMIUM ? "chromium" : "firefox",
  launchOptions:
    !process.env.CASM_TEST_CHROMIUM && process.env.FIREFOX_BIN
      ? { executablePath: process.env.FIREFOX_BIN }
      : {},
});

async function noise(browser: Browser, width: number, height: number): Promise<Buffer> {
  const page = await browser.newPage({ viewport: { width, height } });
  try {
    await page.setContent("<!doctype html><style>body{margin:0}</style><canvas></canvas>");
    await page.locator("canvas").evaluate(
      (canvas: HTMLCanvasElement, [w, h]) => {
        canvas.width = w!;
        canvas.height = h!;
        const context = canvas.getContext("2d")!;
        const image = context.createImageData(w!, h!);
        for (let i = 0; i < image.data.length; i++)
          image.data[i] = i % 4 === 3 ? 255 : Math.floor(Math.random() * 256);
        context.putImageData(image, 0, 0);
      },
      [width, height],
    );
    return await page.locator("canvas").screenshot();
  } finally {
    await page.close();
  }
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const sizeOf = (png: Buffer) => ({ width: png.readUInt32BE(16), height: png.readUInt32BE(20) });

test("changed sheets that together pass the hub's limit are cut to fit it", async ({ browser }) => {
  test.slow(); // Encodes several large pictures.
  const sheets: Sheet[] = [];
  for (const name of ["a-scenes.ts", "b-scenes.ts", "c-scenes.ts", "d-scenes.ts"])
    sheets.push({ name, png: await noise(browser, 1200, 900), changed: true });
  const total = sheets.reduce((sum, sheet) => sum + sheet.png.length, 0);
  expect(total).toBeGreaterThan(FILE_BYTES);

  const picture = await joinSheets(browser, sheets);
  expect(picture.png.length).toBeLessThanOrEqual(FILE_BYTES);
  expect(picture.png.subarray(0, 8)).toEqual(PNG);
  expect(picture.left.length).toBeGreaterThan(0);
  expect([...picture.shown, ...picture.left].toSorted()).toEqual(sheets.map((sheet) => sheet.name));
  // Sheets keep one image pixel per CSS pixel, so the text in them stays readable.
  expect(sizeOf(picture.png).width).toBe(1200);
});

test("only changed sheets are drawn and the picture stays near the height limit", async ({
  browser,
}) => {
  const sheets: Sheet[] = [
    { name: "a-scenes.ts", png: await noise(browser, 300, 1500), changed: false },
    { name: "b-scenes.ts", png: await noise(browser, 700, 1800), changed: true },
    { name: "c-scenes.ts", png: await noise(browser, 500, 1800), changed: true },
    { name: "d-scenes.ts", png: await noise(browser, 500, 1800), changed: true },
  ];
  const picture = await joinSheets(browser, sheets);
  expect(picture.shown).toEqual(["b-scenes.ts", "c-scenes.ts"]);
  expect(picture.left).toEqual(["d-scenes.ts"]);
  expect(picture.unchanged).toEqual(["a-scenes.ts"]);
  const size = sizeOf(picture.png);
  expect(size.width).toBe(700);
  // The sheets plus a few lines of captions and names.
  expect(size.height).toBeGreaterThanOrEqual(3600);
  expect(size.height).toBeLessThanOrEqual(HEIGHT_LIMIT + 300);
});

test("without changed scenes the picture is a short list of names", async ({ browser }) => {
  const sheets: Sheet[] = [
    { name: "a-scenes.ts", png: await noise(browser, 1200, 2000), changed: false },
    { name: "b-scenes.ts", png: await noise(browser, 1200, 2000), changed: false },
  ];
  const picture = await joinSheets(browser, sheets);
  expect(picture.shown).toEqual([]);
  expect(picture.unchanged).toEqual(["a-scenes.ts", "b-scenes.ts"]);
  expect(picture.png.subarray(0, 8)).toEqual(PNG);
  const size = sizeOf(picture.png);
  expect(size.width).toBe(640);
  expect(size.height).toBeLessThanOrEqual(400);
});
