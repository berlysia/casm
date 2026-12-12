const ns = "http://www.w3.org/2000/svg";
const tags = new Set(
  "g path rect circle ellipse polygon polyline line text tspan title desc".split(" "),
);
export function allowedSvgTag(name: string, root: boolean) {
  return root ? name === "svg" : tags.has(name);
}

// These declarations are recognized only as a Pele signature. None are applied.
const rootDeclarations = new Set([
  "max-width:100%",
  "height:auto",
  "--_bg:var(--pele-bg,#fff)",
  "--_fg:var(--pele-fg,#1f1f1f)",
  "--_m:var(--pele-muted,#6e6e6e)",
  "--_l:var(--pele-line,#1f1f1f)",
  "--_s:var(--pele-surface,#f3f3f3)",
  "--_a:var(--pele-surface-alt,#e6e6e6)",
  "--_b:var(--pele-border,#8a8a8a)",
  "--_c:var(--pele-accent,#5b7bd5)",
  "color:var(--_fg)",
  "--_r:var(--pele-radius,4px)",
  "--_hw:var(--pele-heading-weight,bold)",
  "--_tw:var(--pele-title-weight,bold)",
  "--_fm:var(--pele-font-mono,monospace)",
  "font:16px sans-serif",
  "letter-spacing:normal",
  "word-spacing:normal",
  "text-transform:none",
  "direction:ltr",
  "font-family:var(--pele-font,sans-serif)",
]);
const number = /^-?\d{1,5}(?:\.\d{1,6})?$/;
const paint = /^(?:none|var\(--_(?:bg|fg|[mlsabc])\)|var\(--pele-series-\d{1,2},#[\da-f]{6}\))$/i;
const rules = new Map<string, RegExp>([
  ["fill", paint],
  ["stroke", paint],
  ["stroke-linecap", /^(round|butt|square)$/],
  ["stroke-linejoin", /^(round|bevel|miter)$/],
  ["stroke-dasharray", /^\d{1,3}(?:[ ,]\d{1,3}){0,15}$/],
  ["text-anchor", /^(start|middle|end)$/],
  ["font-weight", /^(bold|normal|[1-9]00|var\(--_[ht]w\))$/],
  ["font-style", /^(normal|italic)$/],
  ["font-family", /^var\(--_fm\)$/],
  ["transform", /^(?:translate|rotate|scale)\(-?[\d.]{1,10}(?:[, ]-?[\d.]{1,10}){0,2}\)$/],
  ["d", /^[Mm][MmZzLlHhVvCcSsQqTtAa0-9., -]{1,32768}$/],
  ["points", /^[\d., -]{1,32768}$/],
]);
for (const key of "x y x1 x2 y1 y2 dx dy cx cy r rx ry width height font-size stroke-width opacity fill-opacity stroke-opacity".split(
  " ",
))
  rules.set(key, number);

function reject(): never {
  throw new Error("Unsupported Mermaid SVG");
}

// Return only validated presentation attributes. Never copy CSS, IDs or class names.
export function svgAttribute(tag: string, name: string, value: string): [string, string] | null {
  if (/url\s*\(/i.test(value)) reject();
  if (name === "style") {
    if (tag === "svg" && value.split(";").every((part) => rootDeclarations.has(part))) return null;
    if (tag === "rect" && value === "rx:var(--_r)") return ["rx", "4"];
    reject();
  }
  if (name === "class" && /^(?:pele[\w-]*)(?: pele[\w-]*)*$/.test(value)) return null;
  if (name === "data-id" && /^[\p{L}\p{N}_. -]{1,256}$/u.test(value)) return null;
  if (name === "xml:space" && value === "preserve") return null;
  if (tag === "svg") {
    if (name === "xmlns" && value === ns) return null;
    if (name === "role" && value === "graphics-document document") return null;
    if (name === "aria-roledescription" && /^[\w-]+$/.test(value)) return null;
    if (name === "viewBox" && /^0 0 [1-9]\d{0,4} [1-9]\d{0,4}$/.test(value)) return [name, value];
  }
  if (!rules.get(name)?.test(value)) reject();
  return [name, value];
}

export function rebuildSvg(xml: string) {
  if (xml.length > 512_000 || /<[!?]/.test(xml)) reject();
  const root = new DOMParser().parseFromString(xml, "image/svg+xml").documentElement;
  let remaining = 5000;
  function copy(source: Element, depth: number): SVGElement {
    const tag = source.tagName;
    if (
      --remaining < 0 ||
      depth > 32 ||
      source.namespaceURI !== ns ||
      !allowedSvgTag(tag, depth === 0)
    )
      reject();
    const target = document.createElementNS(ns, tag);
    for (const attr of source.attributes) {
      const pair = svgAttribute(tag, attr.name, attr.value);
      if (pair) target.setAttribute(...pair);
    }
    for (const child of source.childNodes) {
      if (child instanceof Element) target.append(copy(child, depth + 1));
      else if (child.nodeType === Node.TEXT_NODE) target.append(child.textContent ?? "");
      else reject();
    }
    return target;
  }
  const svg = copy(root, 0);
  if (!svg.hasAttribute("viewBox") || !svg.childElementCount) reject();
  return svg;
}
