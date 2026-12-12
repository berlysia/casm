import { rebuildSvg } from "./mermaid-svg.ts";

export function canRender(source: string) {
  return (
    source.length > 0 &&
    source.length <= 6000 &&
    source.split("\n").length <= 200 &&
    !/(?:<\/?(?:script|style|foreignObject|img|image|iframe|svg|a)\b|\bon\w+\s*=|url\s*\(|javascript:|%%\{|(?:^|[;\n])\s*(?:click|style|classDef|linkStyle)\s)/i.test(
      source,
    )
  );
}

function layout(url: string, source: string, signal: AbortSignal) {
  return new Promise<string | null>((resolve) => {
    const worker = new Worker(url, { type: "module" });
    const cancel = () => finish(null);
    const timer = setTimeout(cancel, 3000);
    function finish(xml: string | null) {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      worker.terminate();
      resolve(xml);
    }
    signal.addEventListener("abort", cancel, { once: true });
    worker.addEventListener("message", ({ data }) =>
      finish(typeof data === "string" ? data : null),
    );
    worker.addEventListener("error", (event) => {
      event.preventDefault();
      cancel();
    });
    worker.postMessage(source, []);
  });
}

function button(label: string) {
  const el = document.createElement("button");
  el.type = "button";
  el.textContent = label;
  return el;
}

function diagram(pre: HTMLElement, source: string, svg: SVGElement) {
  const box = document.createElement("figure");
  box.className = "mermaid";
  const tools = document.createElement("div");
  const toggle = button("原文");
  const copy = button("コピー");
  copy.title = "Mermaid の原文をコピー";
  const zoom = button("拡大");
  tools.append(toggle, copy, zoom);
  const scroll = document.createElement("div");
  scroll.className = "mermaid-scroll";
  scroll.tabIndex = 0;
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "Mermaid 図");
  scroll.append(svg);
  toggle.addEventListener("click", () => {
    scroll.hidden = zoom.hidden = !scroll.hidden;
    pre.hidden = !scroll.hidden;
    toggle.textContent = pre.hidden ? "原文" : "図";
  });
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(source);
      copy.textContent = "コピー済み";
    } catch {
      copy.textContent = "コピー失敗";
    }
    setTimeout(() => {
      copy.textContent = "コピー";
    }, 2000);
  });
  zoom.addEventListener("click", () => {
    const large = scroll.classList.toggle("expanded");
    zoom.textContent = large ? "幅に合わせる" : "拡大";
  });
  svg.addEventListener("click", () => zoom.click());
  pre.replaceWith(box);
  pre.hidden = true;
  box.append(tools, scroll, pre);
}

// Bound concurrency even when a history page contains many fences.
let queue = Promise.resolve();
export function renderMermaid(pre: HTMLElement, source: string, signal: AbortSignal) {
  const url = document.querySelector<HTMLScriptElement>("script[data-mermaid-worker]")?.dataset
    .mermaidWorker;
  if (!url || !canRender(source)) return;
  queue = queue
    .then(async () => {
      if (signal.aborted) return;
      const xml = await layout(url, source, signal);
      if (xml && !signal.aborted) diagram(pre, source, rebuildSvg(xml));
    })
    .catch(() => {
      // Keep the original sanitized code on worker or XML failures.
    });
}
