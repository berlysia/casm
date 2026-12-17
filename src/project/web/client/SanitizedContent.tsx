import DOMPurify from "dompurify";
import { Marked, Renderer, type Tokens } from "marked";
import { renderMermaid } from "./mermaid.ts";
import cjk from "marked-cjk-friendly";
import { lazy, useLayoutEffect, useRef } from "react";
import { isMarkdownLinkAllowed, splitRefs } from "./model/text.ts";
import type { IdBadge } from "./model/links.ts";

const marked = new Marked({ gfm: true, breaks: true }, cjk());
const tags =
  "p br hr h1 h2 h3 h4 h5 h6 ul ol li strong em b i del s code pre a table thead tbody tr th td blockquote".split(
    " ",
  );

// Carry token identity through sanitization without trusting user HTML.
class MarkdownRenderer extends Renderer {
  sources = new Map<string, string>();
  truncatedEnd = "";
  override code(token: Tokens.Code) {
    const html = super.code(token);
    if (token.lang?.toLowerCase() !== "mermaid") return html;
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(token.raw)?.[1];
    if (
      !fence ||
      !new RegExp("\\n {0,3}" + fence[0] + "{" + fence.length + ",}[ \\t]*\\n?$").test(token.raw) ||
      this.truncatedEnd.endsWith(token.raw)
    )
      return html;
    const id = crypto.randomUUID();
    this.sources.set(id, token.text);
    return html.replace("<pre>", `<pre title="${id}">`);
  }
}

// A known id becomes a button: `open` marks a question still waiting for the person. `badge`
// shows beside the id where what it names stands now, read from the ledger.
export type IdLink = { label: string; open?: boolean; badge?: IdBadge; go: () => void };
export type LinkId = (id: string) => IdLink | null;

function badgeElement(badge: IdBadge): HTMLElement {
  const element = document.createElement("span");
  element.className = `id-badge is-${badge.tone}`;
  element.textContent = badge.text;
  if (badge.detail) {
    const detail = document.createElement("span");
    detail.className = "id-badge-detail";
    detail.textContent = ` ${badge.detail}`;
    element.append(detail);
  }
  return element;
}

function keepIdsWhole(fragment: DocumentFragment, linkId?: LinkId) {
  const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT);
  const found: Text[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (splitRefs(node.data).length > 1 && !node.parentElement?.closest("pre")) found.push(node);
  }
  for (const node of found) {
    // Code spans and links keep their text; only prose ids open what they name.
    const plain = !node.parentElement?.closest("code, a, button");
    node.replaceWith(
      ...splitRefs(node.data).flatMap((part, i): (string | HTMLElement)[] => {
        if (i % 2 === 0) return [part];
        const link = plain ? linkId?.(part) : null;
        if (!link && part.startsWith("#")) return [part];
        const id = document.createElement(link ? "button" : "span");
        id.className = "id-text";
        id.textContent = part;
        if (link && id instanceof HTMLButtonElement) {
          id.type = "button";
          id.className = `id-text id-link${link.open ? " is-open" : ""}`;
          id.title = link.label;
          id.setAttribute("aria-label", `${part}　${link.label}`);
          id.addEventListener("click", link.go);
        }
        return link?.badge ? [id, badgeElement(link.badge)] : [id];
      }),
    );
  }
}

function markdownFragment(
  value: string,
  signal: AbortSignal,
  truncated: boolean,
  openTopic?: (slug: string) => void,
  linkId?: LinkId,
) {
  const renderer = new MarkdownRenderer();
  if (truncated && !value.endsWith("\n")) renderer.truncatedEnd = value;
  const fragment = DOMPurify.sanitize(marked.parse(value, { async: false, renderer }), {
    ALLOWED_TAGS: tags,
    ALLOWED_ATTR: ["href", "title", "align", "start"],
    ALLOW_DATA_ATTR: false,
    RETURN_DOM_FRAGMENT: true,
  });
  for (const link of fragment.querySelectorAll("a")) {
    const topic = /^topics\/([a-z0-9][a-z0-9-]{0,39})\.md$/.exec(link.getAttribute("href") ?? "");
    if (topic && openTopic) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = link.textContent;
      button.addEventListener("click", () => openTopic(topic[1]!));
      link.replaceWith(button);
    } else if (isMarkdownLinkAllowed(link.getAttribute("href"))) {
      link.target = "_blank";
      link.rel = "noopener noreferrer";
    } else {
      const span = document.createElement("span");
      span.textContent = link.textContent;
      link.replaceWith(span);
    }
  }
  for (const table of fragment.querySelectorAll("table")) {
    const scroll = document.createElement("div");
    scroll.className = "md-table-scroll";
    scroll.tabIndex = 0;
    scroll.setAttribute("role", "region");
    scroll.setAttribute("aria-label", "表の横スクロール領域");
    table.replaceWith(scroll);
    scroll.append(table);
  }
  for (const pre of fragment.querySelectorAll<HTMLPreElement>("pre[title]")) {
    const source = renderer.sources.get(pre.title);
    if (source === undefined) continue;
    pre.removeAttribute("title");
    renderMermaid(pre, source, signal);
  }
  keepIdsWhole(fragment, linkId);
  return fragment;
}

function plainPatch(patch: string) {
  const pre = document.createElement("pre");
  pre.className = "diff";
  for (const line of patch.split("\n")) {
    const span = document.createElement("span");
    const kind = /^(\+\+\+|---|diff --git|index )/.test(line)
      ? "file"
      : line.startsWith("@@")
        ? "hunk"
        : line.startsWith("+")
          ? "add"
          : line.startsWith("-")
            ? "del"
            : null;
    span.className = kind ? `diff-line diff-${kind}` : "diff-line";
    span.textContent = line;
    pre.append(span, "\n");
  }
  return pre;
}

function loadDiffStyle() {
  const style = document.querySelector<HTMLLinkElement>("link[data-diff-css]");
  const href = style?.dataset.diffCss;
  if (!href) return;
  const link = document.createElement("link");
  link.id = "diff-css";
  link.rel = "stylesheet";
  link.href = href;
  return new Promise<void>((resolve, reject) => {
    link.addEventListener("load", () => resolve(), { once: true });
    link.addEventListener("error", () => reject(new Error("Could not load the diff stylesheet")), {
      once: true,
    });
    style.before(link);
  });
}

type ContentProps = { text: string; className: string };

// The only component that gives library-generated markup to the DOM.
export function SanitizedContent({
  text,
  className,
  renderDiff,
  limit = 8000,
  openTopic,
  linkId,
}: ContentProps & {
  limit?: number;
  openTopic?: (slug: string) => void;
  linkId?: LinkId;
  renderDiff?: (patch: string) => Node;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const host = ref.current!;
    if (renderDiff) {
      try {
        host.replaceChildren(renderDiff(text));
      } catch {
        host.replaceChildren(plainPatch(text));
      }
      return;
    }
    const value = text.slice(0, limit);
    const controller = new AbortController();
    try {
      host.replaceChildren(
        markdownFragment(value, controller.signal, value.length < text.length, openTopic, linkId),
      );
      host.className = className + " md";
    } catch {
      host.textContent = value;
      host.className = className + " plain";
    }
    return () => controller.abort();
  }, [text, renderDiff, className, limit, openTopic, linkId]);
  return <div ref={ref} className={className} />;
}

export const SanitizedDiff = lazy(async () => {
  let renderDiff: (patch: string) => Node;
  try {
    const [{ html }] = await Promise.all([import("diff2html"), loadDiffStyle()]);
    renderDiff = (patch) =>
      DOMPurify.sanitize(
        html(patch, {
          drawFileList: false,
          outputFormat: "line-by-line",
          matching: "lines",
          colorScheme: "auto" as import("diff2html/lib/types").ColorSchemeType,
        }),
        {
          RETURN_DOM_FRAGMENT: true,
          FORBID_TAGS: ["style", "script", "form", "input", "button"],
          FORBID_ATTR: ["style"],
        },
      );
  } catch {
    renderDiff = plainPatch;
  }
  return {
    default: function DiffContent(props: ContentProps) {
      return <SanitizedContent {...props} renderDiff={renderDiff} />;
    },
  };
});
