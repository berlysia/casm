import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { ensureWebBuild } from "../src/project/web/build.ts";
import { canRender } from "../src/project/web/client/mermaid.ts";
import { renderXml } from "../src/project/web/client/mermaid-render.ts";
import { allowedSvgTag, svgAttribute } from "../src/project/web/client/mermaid-svg.ts";

test("vendored Pele 1.6.0 and its license match the upstream distribution", () => {
  for (const [file, hash] of Object.entries({
    "pele.mjs": "f5f81e8e796a36340f593f676466189c9183626082a5c6efab9b02a92c9a1da7",
    "PELE-LICENSE": "311bccc30de6f7b9cbfb64232bb0c911ccb2191abe316550813ae25b2c7925b9",
  })) {
    const data = readFileSync(new URL("../src/project/web/client/vendor/" + file, import.meta.url));
    assert.equal(createHash("sha256").update(data).digest("hex"), hash);
  }
});

test("SVG allowlist discards metadata, normalizes corners and rejects active content", () => {
  assert.equal(allowedSvgTag("svg", true), true);
  assert.equal(allowedSvgTag("path", false), true);
  for (const tag of [
    "script",
    "style",
    "foreignObject",
    "image",
    "a",
    "use",
    "animate",
    "svg",
    "unknown",
  ]) {
    assert.equal(allowedSvgTag(tag, false), false);
  }
  assert.deepEqual(svgAttribute("rect", "style", "rx:var(--_r)"), ["rx", "4"]);
  assert.equal(svgAttribute("g", "class", "pele-edge"), null);
  assert.deepEqual(svgAttribute("text", "fill", "var(--_fg)"), ["fill", "var(--_fg)"]);
  for (const [name, value] of Object.entries({
    style: "rx:var(--_r);opacity:0",
    onclick: "alert(1)",
    onload: "alert(1)",
    href: "https://example.test",
    "xlink:href": "#x",
    stroke: "url(#x)",
    fill: "URL(https://evil.test)",
    transform: "rotate(0);color:red",
    filter: "blur(1px)",
    class: "hidden",
    d: "M0 0<script>",
  }))
    assert.throws(() => svgAttribute("rect", name, value));
  assert.throws(() => svgAttribute("svg", "style", "max-width:100%;position:fixed"));
});

test("oversized, malicious and malformed sources fall back", async () => {
  assert.equal(canRender("graph LR\n A-->B"), true);
  for (const source of [
    "a".repeat(6001),
    "a\n".repeat(201),
    "graph TD\nA[<script>]",
    "graph TD\nstyle A fill:url(#x)",
  ])
    assert.equal(canRender(source), false);
  assert.equal(await renderXml("graph TD\n A -->"), null);
  assert.equal(await renderXml('graph TD\n A --> B\n click A "https://example.test"'), null);
  assert.match((await renderXml("graph TD\n A[開始] --> B[終了]")) ?? "", /開始/);
});

test("only the worker dynamically imports the separate Pele chunk", async (t) => {
  const { dir, assets } = await ensureWebBuild();
  const assetPath = (prefix: string) => {
    const path = Object.keys(assets).find(
      (p) => p.startsWith("/assets/" + prefix + "-") && p.endsWith(".js"),
    );
    assert.ok(path);
    return join(dir, path);
  };
  const asset = (prefix: string) => readFileSync(assetPath(prefix), "utf8");
  assert.match(asset("mermaid-worker"), /import\("\.\/pele-[\w-]+\.js"\)/);
  assert.doesNotMatch(asset("app"), /pele-[\w-]+\.js|flowchart-elk/);
  assert.match(asset("pele"), /flowchart-elk/);

  // Exercise the unmodified module graph, including the worker's relative import.
  const scope = new EventTarget();
  const result = Promise.withResolvers<string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, "self");
  Object.defineProperty(globalThis, "self", {
    configurable: true,
    value: Object.assign(scope, { postMessage: result.resolve }),
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "self", original);
    else Reflect.deleteProperty(globalThis, "self");
  });
  await import(pathToFileURL(assetPath("mermaid-worker")).href);
  scope.dispatchEvent(new MessageEvent("message", { data: "graph LR\n A[開始] --> B[終了]" }));
  assert.match(await result.promise, /終了/);
});
