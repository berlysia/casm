// Puts the scene sheets of verify-shot.ts into one PNG that the hub accepts. The picture is
// what a person and a reviewer look at to judge the branch, so it shows only the scenes this
// branch changed, at one image pixel per CSS pixel so the text stays readable, and stops at
// HEIGHT_LIMIT so the picture can be looked over at once. The other scenes are named at the end;
// every scene has still run its checks by then, only its picture is left out. FILE_BYTES, the
// hub's limit for one PNG, still holds.
import type { Browser } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { FILE_BYTES } from "../../src/project/files.ts";

export type Sheet = { name: string; png: Buffer; changed: boolean };
export type Picture = { png: Buffer; shown: string[]; left: string[]; unchanged: string[] };
export type Plan = { shown: Sheet[]; left: Sheet[]; unchanged: Sheet[] };

// What the sheets themselves may take, so captions, the lists of names and encoding
// differences between the sheets and the joined picture still fit under FILE_BYTES.
export const SHEET_BUDGET = Math.floor(FILE_BYTES * 0.9);
// The joined sheets stop at this many CSS pixels from the top, so the picture stays small
// enough to look over. A first sheet taller than this is still shown, so a changed screen is
// never reduced to its name alone.
export const HEIGHT_LIMIT = 4000;

// A PNG keeps its width in bytes 16-19 and its height in bytes 20-23.
const widthOf = (png: Buffer) => png.readUInt32BE(16);
const heightOf = (png: Buffer) => png.readUInt32BE(20);

// The changed sheets in name order, while they fit both the byte budget and the height limit;
// a sheet that does not fit is left out and the next one is tried, so a small scene is not
// dropped for a large one. Unchanged sheets are only named.
export function planSheets(
  sheets: Sheet[],
  { budget = SHEET_BUDGET, height = HEIGHT_LIMIT }: { budget?: number; height?: number } = {},
): Plan {
  const shown: Sheet[] = [];
  const left: Sheet[] = [];
  let bytes = 0;
  let tall = 0;
  for (const sheet of sheets.filter((one) => one.changed)) {
    const fitsBytes = bytes + sheet.png.length <= budget;
    const fitsHeight = shown.length === 0 || tall + heightOf(sheet.png) <= height;
    if (fitsBytes && fitsHeight) {
      shown.push(sheet);
      bytes += sheet.png.length;
      tall += heightOf(sheet.png);
    } else left.push(sheet);
  }
  return { shown, left, unchanged: sheets.filter((one) => !one.changed) };
}

// Scene files that differ from the default branch, in the worktree or in commits not yet on it.
// The newest merge base among the known default refs is used, because a local main can lag
// behind the branch's last sync. Without any such ref, no scene counts as changed.
export function changedScenes(cwd: string, names: string[]): Set<string> {
  const run = (args: string[]) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    return result.status === 0 ? result.stdout.trim() : undefined;
  };
  const top = run(["rev-parse", "--show-toplevel"]);
  if (!top) return new Set();
  const bases = new Set<string>();
  for (const ref of ["origin/HEAD", "origin/main", "origin/master", "main", "master"]) {
    const base = run(["merge-base", "HEAD", ref]);
    if (base) bases.add(base);
  }
  const base = [...bases].find((one) =>
    [...bases].every(
      (other) =>
        spawnSync("git", ["merge-base", "--is-ancestor", other, one], { cwd }).status === 0,
    ),
  );
  if (!base) return new Set();
  const paths = [
    ...(run(["diff", "--name-only", "--relative", base, "--", "."]) ?? "").split("\n"),
    ...(run(["ls-files", "--others", "--exclude-standard", "--", "."]) ?? "").split("\n"),
  ];
  const changed = new Set(paths.map((path) => path.split("/").at(-1)));
  return new Set(names.filter((name) => changed.has(name)));
}

// A heading, the shown sheets one above the other under their file names, then the names of
// the scenes left out. A joined picture over FILE_BYTES drops its last shown scene and is
// joined again; with no scene to show the picture is the heading and the names alone.
export async function joinSheets(browser: Browser, sheets: Sheet[]): Promise<Picture> {
  let { shown, left, unchanged } = planSheets(sheets);
  for (;;) {
    const png = await stack(browser, { shown, left, unchanged });
    if (png.length <= FILE_BYTES)
      return {
        png,
        shown: shown.map((sheet) => sheet.name),
        left: left.map((sheet) => sheet.name),
        unchanged: unchanged.map((sheet) => sheet.name),
      };
    if (shown.length === 0)
      throw new Error("場面の名前だけの画像も " + FILE_BYTES + " バイトに収まりません");
    left = [shown.at(-1)!, ...left];
    shown = shown.slice(0, -1);
  }
}

const escape = (text: string) =>
  text.replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char]!);
const nameList = (sheets: Sheet[]) => escape(sheets.map((sheet) => sheet.name).join("、"));

export function heading({ shown, left, unchanged }: Plan): string {
  const all = shown.length + left.length + unchanged.length;
  const changed = shown.length + left.length;
  if (changed === 0) return `この枝で変えた場面はありません（全 ${all} 場面のテストは実行済み）`;
  return `この枝で変えた場面 ${changed} 個のうち ${shown.length} 個を等倍で載せています（全 ${all} 場面のテストは実行済み）`;
}

async function stack(browser: Browser, plan: Plan): Promise<Buffer> {
  const { shown, left, unchanged } = plan;
  const width = Math.max(640, ...shown.map((sheet) => widthOf(sheet.png)));
  const page = await browser.newPage({ viewport: { width, height: 100 }, locale: "ja-JP" });
  try {
    const parts = [`<h1>${escape(heading(plan))}</h1>`];
    for (const sheet of shown)
      parts.push(
        `<h2>${escape(sheet.name)}</h2>` +
          `<img src="data:image/png;base64,${sheet.png.toString("base64")}">`,
      );
    if (left.length > 0)
      parts.push(`<p>画像の上限に収まらず載せなかった、この枝で変えた場面: ${nameList(left)}</p>`);
    if (unchanged.length > 0)
      parts.push(`<p>この枝で変えていない場面（画像は省略）: ${nameList(unchanged)}</p>`);
    await page.setContent(
      "<!doctype html><style>body { margin: 0; font: 16px sans-serif; } img { display: block; }" +
        " h1, h2, p { margin: 0; padding: 8px 12px; font-size: 16px; overflow-wrap: anywhere; }" +
        " h1, h2 { background: #222; color: #fff; } p { background: #eee; color: #111; }" +
        `</style>${parts.join("")}`,
    );
    await page
      .locator("img")
      .evaluateAll((all) => Promise.all(all.map((image) => (image as HTMLImageElement).decode())));
    return await page.screenshot({ fullPage: true });
  } finally {
    await page.close();
  }
}
