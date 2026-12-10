import DOMPurify from "dompurify";
import { Marked } from "marked";
import cjk from "marked-cjk-friendly";
import { lazy, useLayoutEffect, useRef } from "react";
import { isMarkdownLinkAllowed } from "./model/text.ts";

const marked = new Marked({ gfm: true, breaks: true }, cjk());
const tags =
  "p br hr h1 h2 h3 h4 h5 h6 ul ol li strong em b i del s code pre a table thead tbody tr th td blockquote".split(
    " ",
  );

function markdownFragment(value: string, openTopic?: (slug: string) => void) {
  const fragment = DOMPurify.sanitize(marked.parse(value, { async: false }), {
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
}: ContentProps & {
  limit?: number;
  openTopic?: (slug: string) => void;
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
    try {
      host.replaceChildren(markdownFragment(value, openTopic));
      host.className = className + " md";
    } catch {
      host.textContent = value;
      host.className = className + " plain";
    }
  }, [text, renderDiff, className, limit, openTopic]);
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
