// Puts the scene sheets of verify-shot.ts into one PNG that the hub accepts. The hub keeps one
// PNG of at most FILE_BYTES per check, and the scenes grow with every screen added, so the
// picture cannot hold all of them at full size. Sheets stay at one image pixel per CSS pixel so
// the text stays readable; instead, the scenes this branch changed come first, the others follow
// while they fit, and the picture ends with the names of the scenes left out. Every scene has
// still run its checks by then; only its picture is left out.
import type { Browser } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { FILE_BYTES } from "../../src/project/files.ts";

export type Sheet = { name: string; png: Buffer; changed: boolean };
export type Picture = { png: Buffer; shown: string[]; left: string[] };

// What the sheets themselves may take, so captions, the list of left-out scenes and encoding
// differences between the sheets and the joined picture still fit under FILE_BYTES.
export const SHEET_BUDGET = Math.floor(FILE_BYTES * 0.9);

// Changed scenes first, then the rest, each in name order; a sheet that would pass the budget is
// left out and the next one is tried, so a small scene is not dropped for a large one.
export function planSheets(
  sheets: Sheet[],
  budget = SHEET_BUDGET,
): { shown: Sheet[]; left: Sheet[] } {
  const ordered = [
    ...sheets.filter((sheet) => sheet.changed),
    ...sheets.filter((sheet) => !sheet.changed),
  ];
  const shown: Sheet[] = [];
  const left: Sheet[] = [];
  let used = 0;
  for (const sheet of ordered) {
    if (used + sheet.png.length <= budget) {
      shown.push(sheet);
      used += sheet.png.length;
    } else left.push(sheet);
  }
  return { shown, left };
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

// One above the other, each under its file name, then the names of the scenes left out. A
// joined picture over FILE_BYTES drops its last shown scene and is joined again.
export async function joinSheets(browser: Browser, sheets: Sheet[]): Promise<Picture> {
  let { shown, left } = planSheets(sheets);
  for (;;) {
    if (shown.length === 0)
      throw new Error(
        "どの場面の画像も " +
          FILE_BYTES +
          " バイトに収まりません: " +
          sheets.map((sheet) => `${sheet.name}（${sheet.png.length} バイト）`).join("、"),
      );
    const png = await stack(browser, shown, left);
    if (png.length <= FILE_BYTES)
      return {
        png,
        shown: shown.map((sheet) => sheet.name),
        left: left.map((sheet) => sheet.name),
      };
    left = [shown.at(-1)!, ...left];
    shown = shown.slice(0, -1);
  }
}

const escape = (text: string) =>
  text.replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char]!);

async function stack(browser: Browser, shown: Sheet[], left: Sheet[]): Promise<Buffer> {
  // A PNG keeps its width in bytes 16-19.
  const width = Math.max(640, ...shown.map((sheet) => sheet.png.readUInt32BE(16)));
  const page = await browser.newPage({ viewport: { width, height: 900 }, locale: "ja-JP" });
  try {
    const parts = shown.map(
      (sheet) =>
        `<h2>${escape(sheet.name)}${sheet.changed ? "（この枝で変更）" : ""}</h2>` +
        `<img src="data:image/png;base64,${sheet.png.toString("base64")}">`,
    );
    if (left.length > 0)
      parts.push(
        "<p>画像の上限（8 MiB）に収まらず載せなかった場面（テストは実行済み）: " +
          escape(left.map((sheet) => sheet.name).join("、")) +
          "</p>",
      );
    await page.setContent(
      "<!doctype html><style>body { margin: 0; font: 16px sans-serif; } img { display: block; }" +
        " h2, p { margin: 0; padding: 8px 12px; font-size: 16px; background: #222; color: #fff; }" +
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
