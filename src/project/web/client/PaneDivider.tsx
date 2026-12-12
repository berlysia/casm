import { useEffect, useRef } from "react";

// Keep the flexible thread column usable even after the window shrinks.
export function PaneDivider({ side }: { side: "list" | "main" }) {
  const origin = useRef(0);
  const variable = side === "list" ? "--list-width" : "--main-width";
  const label = side === "list" ? "スレッド一覧" : "調整役";
  const min = side === "list" ? 210 : 300;
  // The CSP (style-src 'self') rules out inline styles, so each divider owns a
  // constructed stylesheet that carries its width to the grid.
  const sheet = useRef<CSSStyleSheet>(null);
  useEffect(
    () => () => {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet.current);
    },
    [],
  );
  function resize(width: number) {
    const target = Math.max(min, Math.round(width));
    const own = (sheet.current ??= new CSSStyleSheet());
    if (!document.adoptedStyleSheets.includes(own))
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, own];
    own.replaceSync(`.ws-grid { ${variable}: ${target}px; }`);
  }
  const reset = () => sheet.current?.replaceSync("");
  return (
    <div
      className="pane-divider"
      role="separator"
      tabIndex={0}
      aria-label={label + "の幅"}
      aria-orientation="vertical"
      title="ドラッグで幅を変更、ダブルクリックで戻す"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        const node = e.currentTarget;
        origin.current = node.previousElementSibling!.getBoundingClientRect().width - e.clientX;
        node.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) resize(origin.current + e.clientX);
      }}
      onDoubleClick={reset}
      onKeyDown={(e) => {
        const node = e.currentTarget;
        if (e.key === "Enter") {
          reset();
          return;
        }
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        resize(
          node.previousElementSibling!.getBoundingClientRect().width +
            (e.key === "ArrowLeft" ? -30 : 30),
        );
      }}
    />
  );
}
