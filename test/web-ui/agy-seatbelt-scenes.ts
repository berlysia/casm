import type { Browser } from "@playwright/test";
import { measureSeatbelt } from "../agy-seatbelt-timing.ts";

// The host keeps the picture but not successful test logs. Measure again here
// so no result file can be stale or shared with a concurrent verification.
export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const result = measureSeatbelt();
  const page = await browser.newPage({ viewport: { width: 960, height: 260 } });
  try {
    await page.setContent(`<!doctype html><html lang="ja"><meta charset="utf-8">
      <style>
        body { margin: 30px 40px; font: 18px/1.6 sans-serif; color: #18314a }
        h1 { margin: 0; font-size: 26px }
        strong { display: block; margin: 14px 0; font-size: 28px; color: #10634e }
        p { margin: 0 }
      </style>
      <h1>macOS · agy の起動前に行う隔離検査</h1>
      <strong>${result
        ? `全 ${result.count} 回合格　中央値 ${result.median.toFixed(2)} ms　最大 ${result.max.toFixed(2)} ms`
        : "未計測　macOS のホストで Seatbelt を適用できませんでした"}</strong>
      <p>撮影時に、Seatbelt の設定生成から検査用の Node.js プロセス終了までを計測します。</p>
      <p>作業場内だけで書き込み用に開けるかを、ダミーファイルで確認します。</p>
      <p>agy の起動と実認証は含みません。</p></html>`);
    return await page.screenshot();
  } finally {
    await page.close();
  }
}
