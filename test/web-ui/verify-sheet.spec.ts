// The verify picture stays within the hub's limit for one PNG even when the scene sheets
// together pass it. Sheets of random pixels stand in for scenes, because they hardly compress.
import { expect, test, type Browser } from "@playwright/test";
import { FILE_BYTES } from "../../src/project/files.ts";
import { joinSheets, type Sheet } from "./verify-sheet.ts";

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

test("the joined picture fits the hub's limit and names the scenes left out", async ({
  browser,
}) => {
  test.slow(); // Encodes several large pictures.
  const sheets: Sheet[] = [];
  for (const name of ["a-scenes.ts", "b-scenes.ts", "c-scenes.ts", "d-scenes.ts"])
    sheets.push({ name, png: await noise(browser, 1200, 900), changed: name === "d-scenes.ts" });
  const total = sheets.reduce((sum, sheet) => sum + sheet.png.length, 0);
  expect(total).toBeGreaterThan(FILE_BYTES);

  const picture = await joinSheets(browser, sheets);
  expect(picture.png.length).toBeLessThanOrEqual(FILE_BYTES);
  expect(picture.png.subarray(0, 8)).toEqual(
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  );
  expect(picture.shown[0]).toBe("d-scenes.ts");
  expect(picture.left.length).toBeGreaterThan(0);
  expect([...picture.shown, ...picture.left].toSorted()).toEqual(sheets.map((sheet) => sheet.name));
  // Sheets keep one image pixel per CSS pixel, so the text in them stays readable.
  expect(picture.png.readUInt32BE(16)).toBe(1200);
});

test("small sheets are all shown", async ({ browser }) => {
  const sheets: Sheet[] = [
    { name: "a-scenes.ts", png: await noise(browser, 300, 200), changed: false },
    { name: "b-scenes.ts", png: await noise(browser, 700, 100), changed: false },
  ];
  const picture = await joinSheets(browser, sheets);
  expect(picture.shown).toEqual(["a-scenes.ts", "b-scenes.ts"]);
  expect(picture.left).toEqual([]);
  expect(picture.png.readUInt32BE(16)).toBe(700);
});
