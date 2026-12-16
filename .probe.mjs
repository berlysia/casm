import { chromium, firefox } from "@playwright/test";
for (const [name, bt] of [["firefox", firefox]]) {
  const b = await bt.launch();
  const p = await b.newPage();
  for (const lang of ["", "ja"]) {
    await p.setContent(`<!doctype html><html${lang ? ` lang="${lang}"` : ""}><body style="font:32px sans-serif">直骨戻 sans-serif<p style="font-family:system-ui">直骨戻 system-ui</p><p style="font-family:Inter,'Hiragino Sans',sans-serif">直骨戻 hiragino</p></body></html>`);
    await p.screenshot({ path: `${process.argv[2]}/${name}-${lang || "none"}.png` });
  }
  await b.close();
}
