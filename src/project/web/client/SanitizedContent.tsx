import DOMPurify from "dompurify";
import { Marked } from "marked";
import cjk from "marked-cjk-friendly";
import { useLayoutEffect, useRef } from "react";
import { isMarkdownLinkAllowed } from "./model/text.ts";

const marked = new Marked({ gfm: true, breaks: true }, cjk());
const tags =
  "p br hr h1 h2 h3 h4 h5 h6 ul ol li strong em b i del s code pre a table thead tbody tr th td blockquote".split(
    " ",
  );

function markdownFragment(value: string) {
  const fragment = DOMPurify.sanitize(marked.parse(value, { async: false }), {
    ALLOWED_TAGS: tags,
    ALLOWED_ATTR: ["href", "title", "align", "start"],
    ALLOW_DATA_ATTR: false,
    RETURN_DOM_FRAGMENT: true,
  });
  for (const link of fragment.querySelectorAll("a")) {
    if (isMarkdownLinkAllowed(link.getAttribute("href"))) {
      link.target = "_blank";
      link.rel = "noopener noreferrer";
    } else {
      const span = document.createElement("span");
      span.textContent = link.textContent;
      link.replaceWith(span);
    }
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
  if (!style?.dataset.diffCss || document.getElementById("diff-css")) return;
  const link = document.createElement("link");
  link.id = "diff-css";
  link.rel = "stylesheet";
  link.href = style.dataset.diffCss;
  style.before(link);
}

// The only component that gives library-generated markup to the DOM.
export function SanitizedContent({
  text,
  className,
  diff = false,
}: {
  text: string;
  className: string;
  diff?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const host = ref.current!;
    if (!diff) {
      const value = text.slice(0, 8000);
      try {
        host.replaceChildren(markdownFragment(value));
        host.className = className + " md";
      } catch {
        host.textContent = value;
        host.className = className + " plain";
      }
      return;
    }
    let active = true;
    loadDiffStyle();
    void import("diff2html")
      .then(({ html }) => {
        if (!active) return;
        const markup = html(text, {
          drawFileList: false,
          outputFormat: "line-by-line",
          matching: "lines",
          colorScheme: "auto" as import("diff2html/lib/types").ColorSchemeType,
        });
        host.replaceChildren(
          DOMPurify.sanitize(markup, {
            RETURN_DOM_FRAGMENT: true,
            FORBID_TAGS: ["style", "script", "form", "input", "button"],
            FORBID_ATTR: ["style"],
          }),
        );
      })
      .catch(() => {
        if (active) host.replaceChildren(plainPatch(text));
      });
    return () => {
      active = false;
    };
  }, [text, diff, className]);
  return <div ref={ref} className={className} />;
}
