// Static proposal only. All examples, including the two screen captures, use fixture data.
import { expect, type Browser } from "@playwright/test";

const styles = `
  * { box-sizing: border-box }
  body { margin: 0; color: #0f172a; background: #f2f5f9; font: 15px/1.55 system-ui, sans-serif }
  main { padding: 24px; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 20px; align-items: start }
  header { grid-column: 1/-1; display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 16px }
  h1 { margin: 0; font-size: 22px }
  article, .sample { background: white; padding: 18px; border: 1px solid #cbd5e1; border-radius: 12px }
  small, summary { font-size: 13px; font-weight: 600; color: #475569 }
  .thread { display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: baseline; margin-bottom: 6px; font-weight: 600 }
  .thread code { font: 13px monospace; color: #475569 }
  h2 { margin: 6px 0 14px; font-size: 18px; text-wrap: pretty }
  .pair { display: grid; grid-template-columns: 1fr 1fr; gap: 8px }
  section { background: #f2f5f9; padding: 10px; border-radius: 8px }
  section + section { background: #eff6ff }
  b { display: block; margin-bottom: 4px; font-size: 13px; color: #475569 }
  section + section b, summary { color: #1d4ed8 }
  p { margin: 12px 0; font-size: 14px; color: #334155 }
  strong { margin-right: 8px; color: #0f766e }
  aside { padding: 9px 12px; background: #fffbeb; border-left: 3px solid #d97706; margin: 12px 0 }
  footer { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; border-top: 1px solid #e2e8f0; padding-top: 14px }
  button { background: white; color: #1d4ed8; font: inherit; font-weight: 600; font-size: 14px;
    border-radius: 8px; border: 1px solid #bfdbfe; padding: 9px 12px }
  .primary button:first-child { background: #2563eb; border-color: #2563eb; color: white }
  .neutral button { color: #334155; border-color: #cbd5e1 }
  .choice button { width: 100%; text-align: left }
  .choice p { margin: 6px 0 16px }
  .sample { width: 290px; padding: 14px; font-size: 16px }
  .sample span { background: #f0fdfa; color: #0f766e; font-size: 14px; padding: 3px 7px; border-radius: 6px }
  .sample p { margin: 8px 0 0 }
  img { display: block; width: 100%; max-width: 290px }
  @media (max-width: 700px) {
    main { padding: 12px; grid-template-columns: minmax(0, 1fr); gap: 12px }
    article { padding: 14px }
    .pair:has(img) { grid-template-columns: minmax(0, 1fr) }
  }
`;

function compare(before: string, now: string) {
  return `<div class="pair"><section><b>承認したとき</b>${before}</section>
    <section><b>今</b>${now}</section></div>`;
}

function thread(title: string, id: string) {
  return `<div class="thread">${title}<code>${id}</code></div>`;
}

function card(
  heading: string,
  reason: string,
  title: string,
  comparison: string,
  same: string,
  opinion: string,
  focus = "",
) {
  const primary = reason === "動きの変更" || reason === "見た目の変更";
  return `<article>
    ${heading}
    <small>もう一度確認　／　${reason}</small>
    <h2>${title}</h2>
    ${focus && `<aside>${focus}</aside>`}
    ${comparison}
    <p><strong>変わらないこと</strong>${same}</p>
    <p><strong>点検役の見立て</strong>${opinion}</p>
    <details><summary>承認したときからの差分</summary></details>
    <footer class="${primary ? "primary" : "neutral"}"><button>このまま入れる</button><button>前の動きに戻す</button>
      <button>一言添えて直してもらう</button></footer>
  </article>`;
}

const choice = `<article class="choice">
  ${thread("返信欄のキー操作", "t-2b3c4d5e")}
  <small>解消前に選択　／　両立しない変更</small>
  <h2>Enter キーで送信しますか？</h2>
  <p>同じキーに送信と改行が割り当てられました。担当は回答を待ってから直します。</p>
  <button>Enter で改行する　・　推奨</button>
  <p>誤送信を防げます。送信には送信ボタンを使います。</p>
  <button>Enter で送信する</button>
  <p>短い返信が早くなります。改行には Shift が必要です。</p>
  <strong>点検役の見立て</strong>長文の入力中に送ってしまうのを防ぐため、改行を勧めます。
</article>`;

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  try {
    const screen = async (after: boolean) => {
      const badge = "<span>確認待ち</span>";
      await page.setContent(`<style>${styles}</style><div class="sample">
        通知の設定 ${after ? "" : badge}
        <p>メールの配信時間を変更</p>${after ? `<p>${badge}</p>` : ""}
      </div>`);
      const png = await page.locator(".sample").screenshot();
      return `<img alt="通知の設定" src="data:image/png;base64,${png.toString("base64")}">`;
    };
    const pictures = compare(await screen(false), await screen(true));
    const examples = `
      ${card(
        thread("未回答の質問を順に開く", "t-1a2b3c4d"),
        "動きの変更",
        "返信すると、次の質問が自動で開きます",
        compare("一覧に戻って自分で選びます。", "次の未回答の質問が開きます。"),
        "返信の内容と送信先は同じです。",
        "続けて答えられます。質問の順番を選びたいときは一覧に戻る操作が増えます。",
      )}
      ${choice}
      ${card(
        thread("通知一覧の状態表示", "t-3c4d5e6f"),
        "見た目の変更",
        "「確認待ち」が説明の下に移ります",
        pictures,
        "表示する条件と文言は同じです。",
        "長い件名でも表示が重なりません。一覧で一度に見える件数は減ります。",
      )}
      ${card(
        thread("共有リンクの管理", "t-4d5e6f70"),
        "権限の変更",
        "編集者も共有リンクを作れます",
        compare("管理者だけが作成できます。", "編集者も作成できます。"),
        "リンクを無効にできるのは管理者だけです。",
        "編集者が管理者の確認を経ずに共有できるようになります。",
        "新しくできること　編集者による共有<br>できなくなること　なし",
      )}
      ${card(
        thread("設定画面の日付入力", "t-5e6f7081"),
        "承認後の外部参照",
        "日付の入力例に公式ガイドの表記を使います",
        compare("例　2026/12/16", "例　2026-12-16"),
        "どちらの形式でも入力できます。",
        "変更は入力例だけです。日付を保存する処理には影響しません。",
        "読んだ資料　日付ライブラリの公式ガイド「日付の形式」<br>使った箇所　設定画面の入力欄に添える例",
      )}
      ${card(
        thread("通信が戻ったときの再送", "t-6f708192"),
        "確認できなかった点",
        "オフライン時の再送処理が変わります",
        compare("復帰後に一度だけ送信。", "復帰後の送信回数は未確認。"),
        "オンラインでは一度だけ送信します。",
        "通信が切れる状況を再現できず、重複送信の可能性が残ります。",
        "重複送信の可能性が残ったまま、この変更を入れますか？",
      )}
    `;
    const shots: string[] = [];
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.setContent(`<!doctype html><html lang="ja"><style>${styles}</style><main>
        <header><h1>承認後の変更を確認する</h1><small>画面案　／　${width}px　／　架空の案件を使った表示例</small></header>
        ${examples}
      </main></html>`);
      await expect(page.locator("article")).toHaveCount(6);
      await expect(page.locator(".thread code")).toHaveText(
        Array.from({ length: 6 }, () => /^t-[a-f0-9]{8}$/),
      );
      const neutral = page.locator(".neutral button:first-child");
      await expect(neutral).toHaveCount(3);
      for (const button of await neutral.all()) {
        await expect(button).toHaveCSS("background-color", "rgb(255, 255, 255)");
        await expect(button).toHaveCSS("color", "rgb(51, 65, 85)");
      }
      await expect(page.locator(".choice button")).toHaveCount(2);
      await expect(page.locator("footer button")).toHaveCount(15);
      await expect(page.locator(".pair img")).toHaveCount(2);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      const shot = await page.screenshot({ fullPage: true });
      shots.push(`<img src="data:image/png;base64,${shot.toString("base64")}">`);
    }
    await page.setViewportSize({ width: 1440 + 390 + 16, height: 900 });
    await page.setContent(`<!doctype html><style>
      body { margin: 0; display: flex; gap: 16px; align-items: flex-start; background: #334155 }
    </style>${shots.join("")}`);
    return await page.screenshot({ fullPage: true });
  } finally {
    await page.close();
  }
}
