import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

test("the browser client keeps markup and inline styles out of React and DOM sinks", () => {
  const dir = fileURLToPath(new URL("../src/project/web/client/", import.meta.url));
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter(
    (entry) => entry.isFile() && /\.tsx?$/.test(entry.name),
  );
  assert.ok(files.some((entry) => entry.name === "main.tsx"));
  for (const entry of files) {
    const path = join(entry.parentPath, entry.name);
    assert.doesNotMatch(
      readFileSync(path, "utf8"),
      /dangerouslySetInnerHTML|\b(?:innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write|\bstyle\s*=\s*\{|\.style\.|setAttribute\(\s*["']style["']/,
      path,
    );
  }
});

test("esbuild is loaded lazily by the application", () => {
  const dir = fileURLToPath(new URL("../src/", import.meta.url));
  const staticEsbuild = /^\s*import\s*(?:(?:[\w$*,\s]|\{[^}]*\})*?\bfrom\s*)?["']esbuild["']/m;
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
    const path = join(entry.parentPath, entry.name);
    assert.doesNotMatch(readFileSync(path, "utf8"), staticEsbuild, path);
  }
});
