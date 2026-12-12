import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Markdown's sanitizer strips class attributes. The client assigns its .md wrapper.
const generatedClasses = new Set([
  "d2h-file-header", // diff2html's file header, hidden in favor of the React summary.
  "d2h-file-wrapper", // diff2html's outer container for each file.
  "d2h-file-diff", // diff2html's container around the line-by-line view.
  "d2h-diff-table", // diff2html's table of changed lines.
  "d2h-ins", // diff2html's insertion cells.
  "d2h-del", // diff2html's deletion cells.
  "d2h-change", // diff2html's inline changes and matched-line cells.
  "d2h-code-line-ctn", // diff2html's inner code spans.
  "d2h-info", // diff2html's hunk header cells.
  "d2h-code-linenumber", // diff2html's shared line-number cell in line-by-line mode.
  "d2h-code-side-linenumber", // diff2html's line-number cells in side-by-side mode.
  "line-num1", // diff2html's old line number inside the shared cell.
  "line-num2", // diff2html's new line number inside the shared cell.
  "d2h-code-line", // diff2html's line-by-line code wrapper.
]);

function cssClasses(css: string) {
  // A prelude scan suffices for the unescaped class selectors in style.css.
  // Mask comments and quoted values so they cannot look like selectors.
  const rules = css.replace(/\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, " ");
  const names = new Set<string>();
  for (const [, prelude = ""] of rules.matchAll(/([^{};]+)\{/g)) {
    if (prelude.trimStart().startsWith("@")) continue;
    for (const [selector] of prelude.matchAll(/\.[a-zA-Z_-][\w-]*/g)) {
      names.add(selector.slice(1));
    }
  }
  return names;
}

function clientClasses(source: string) {
  // Scan the current class-writing idioms: JSX attributes, DOM assignments and classList.
  // JSX expressions may contain ternaries, literal helper arguments, and templates.
  const assignments =
    /\b(?:className|triggerClassName)\s*[:=]\s*("[^"]*"|'[^']*'|\{(?:`[^`]*`|"[^"]*"|'[^']*'|[^}`"'])*\})/g;
  const domWrites = /\.className\s*=\s*([^;\n]+)|\.classList\.(?:add|toggle|replace)\(([^)\n]*)\)/g;
  const names = new Set<string>();
  const prefixes = new Set<string>();
  const expressions = [
    ...Array.from(source.matchAll(assignments), ([, value]) => value),
    ...Array.from(source.matchAll(domWrites), ([, value, args]) => value ?? args),
  ];
  for (const expression of expressions) {
    if (!expression) continue;
    const fragments = /(["'])([\w\s[\]:-]*)\1(\s*\+)?|[`}]([\w\s-]*)(\$\{|`)/g;
    for (const [, , literal, plus, template, next] of expression.matchAll(fragments)) {
      for (const name of (literal ?? template ?? "").split(/\s+/)) {
        if (/^[\w-]+$/.test(name)) names.add(name);
      }
      // Dynamic class families in this client end their literal prefix with a hyphen.
      if (plus || next === "${") {
        const prefix = /[\w-]+-$/.exec(literal ?? template ?? "")?.[0];
        if (prefix) prefixes.add(prefix);
      }
    }
  }
  return { names, prefixes: [...prefixes] };
}

test("class props and defaults retain plain names next to arbitrary utilities", () => {
  const { names } = clientClasses(`<span className="title [overflow-wrap:anywhere]" />
    buttonVariants({ className: "options" })
    function Menu({ triggerClassName = "trigger" }) {}`);
  assert.deepEqual(names, new Set(["title", "options", "trigger"]));
});

test("each stylesheet class has a client source or generated markup", () => {
  const web = new URL("../src/project/web/", import.meta.url);
  const client = fileURLToPath(new URL("client/", web));
  const sources = readdirSync(client, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"));
  const { names, prefixes } = clientClasses(sources.join("\n"));
  const index = readFileSync(new URL("static/index.html", web), "utf8");
  for (const [, , value = ""] of index.matchAll(/\sclass\s*=\s*(["'])(.*?)\1/gs)) {
    for (const name of value.trim().split(/\s+/)) names.add(name);
  }

  const css = readFileSync(new URL("static/style.css", web), "utf8");
  const unused = [...cssClasses(css)].filter(
    (name) =>
      !names.has(name) &&
      !generatedClasses.has(name) &&
      !prefixes.some((prefix) => name.startsWith(prefix)),
  );
  assert.deepEqual(unused.toSorted(), [], "style.css classes with no source in the browser client");
});
