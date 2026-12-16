// Keeps Japanese text in screenshots on Japanese glyphs. Without these defaults Playwright
// opens pages in en-US, and Playwright's Firefox ships intl.accept_languages "und" with a CJK
// fallback order that starts at zh-cn. Han characters then fall back to a Simplified Chinese
// face such as PingFang SC, depending on the host's language settings rather than on the page.
import type { Browser, BrowserContextOptions, LaunchOptions } from "@playwright/test";

export const locale = "ja-JP";

// Launch options for firefox.launch: the language order Firefox uses to pick a CJK font for
// text without its own lang, as on the sheets that join several pictures.
export const firefoxJapanese: LaunchOptions = {
  firefoxUserPrefs: {
    "intl.accept_languages": "ja-JP, ja, en-US, en",
    "font.cjk_pref_fallback_order": "ja,zh-cn,zh-hk,zh-tw,ko",
  },
};

// Gives every page and context of the browser the Japanese locale unless the caller sets
// one, so the scenes keep their own newPage calls.
export function japanesePages(browser: Browser): Browser {
  const newPage = browser.newPage.bind(browser);
  const newContext = browser.newContext.bind(browser);
  browser.newPage = (options: BrowserContextOptions = {}) => newPage({ locale, ...options });
  browser.newContext = (options: BrowserContextOptions = {}) => newContext({ locale, ...options });
  return browser;
}
