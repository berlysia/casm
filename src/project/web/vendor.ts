// casm web: the few library files the window loads, served from node_modules under /vendor/.
// Only the files listed here are served; nothing is read from a CDN.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

type VendorFile = { pkg: string; file: string; type: string };

const JS = "text/javascript; charset=utf-8";
const CSS = "text/css; charset=utf-8";

export const VENDOR: Readonly<Record<string, VendorFile>> = {
  "/vendor/marked.esm.js": { pkg: "marked", file: "lib/marked.esm.js", type: JS },
  "/vendor/purify.es.mjs": { pkg: "dompurify", file: "dist/purify.es.mjs", type: JS },
  "/vendor/diff2html.min.js": { pkg: "diff2html", file: "bundles/js/diff2html.min.js", type: JS },
  "/vendor/diff2html.min.css": { pkg: "diff2html", file: "bundles/css/diff2html.min.css", type: CSS },
};

const require = createRequire(import.meta.url);

// The body and content type of an allow-listed vendor file, or null when it is not listed or
// the package is not installed.
export function vendorFile(path: string): { body: Buffer; type: string } | null {
  if (!Object.hasOwn(VENDOR, path)) return null;
  const entry = VENDOR[path]!;
  try {
    const root = dirname(require.resolve(`${entry.pkg}/package.json`));
    return { body: readFileSync(join(root, entry.file)), type: entry.type };
  } catch {
    return null;
  }
}
