// casm web: the few library files the window loads, served from node_modules under /vendor/.
// Only the files listed here are served; nothing is read from a CDN.
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

type VendorFile = { pkg: string; file: string; type: string };

const JS = "text/javascript; charset=utf-8";
const CSS = "text/css; charset=utf-8";

export const VENDOR: Readonly<Record<string, VendorFile>> = {
  "/vendor/marked.esm.js": { pkg: "marked", file: "lib/marked.esm.js", type: JS },
  "/vendor/marked-cjk-friendly.js": { pkg: "marked-cjk-friendly", file: "dist/index.js", type: JS },
  "/vendor/purify.es.mjs": { pkg: "dompurify", file: "dist/purify.es.mjs", type: JS },
  "/vendor/diff2html.min.js": { pkg: "diff2html", file: "bundles/js/diff2html.min.js", type: JS },
  "/vendor/diff2html.min.css": {
    pkg: "diff2html",
    file: "bundles/css/diff2html.min.css",
    type: CSS,
  },
};

const require = createRequire(import.meta.url);

// The package's directory, found through the node_modules lookup paths rather than its
// exports map (dompurify does not export ./package.json).
function packageRoot(pkg: string): string | null {
  for (const base of require.resolve.paths(pkg) ?? []) {
    const root = join(base, pkg);
    if (existsSync(join(root, "package.json"))) return root;
  }
  return null;
}

// The body and content type of an allow-listed vendor file, or null when it is not listed or
// the package is not installed.
export function vendorFile(path: string): { body: Buffer; type: string } | null {
  if (!Object.hasOwn(VENDOR, path)) return null;
  const entry = VENDOR[path]!;
  try {
    const root = packageRoot(entry.pkg);
    if (root === null) return null;
    return { body: readFileSync(join(root, entry.file)), type: entry.type };
  } catch {
    return null;
  }
}
