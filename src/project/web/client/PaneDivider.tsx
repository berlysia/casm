import { useRef } from "react";

// Keep the flexible thread column usable even after the window shrinks.
export function PaneDivider({ side }: { side: "list" | "main" }) {
  const origin = useRef(0);
  const variable = side === "list" ? "--list-width" : "--main-width";
  const label = side === "list" ? "スレッド一覧" : "調整役";
  const min = side === "list" ? 210 : 300;
  function resize(handle: HTMLDivElement, width: number) {
    const target = Math.max(min, Math.round(width));
    handle.parentElement!.style.setProperty(variable, target + "px");
  }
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
        if (e.currentTarget.hasPointerCapture(e.pointerId))
          resize(e.currentTarget, origin.current + e.clientX);
      }}
      onDoubleClick={(e) => {
        e.currentTarget.parentElement!.style.removeProperty(variable);
      }}
      onKeyDown={(e) => {
        const node = e.currentTarget;
        if (e.key === "Enter") {
          node.parentElement!.style.removeProperty(variable);
          return;
        }
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        resize(
          node,
          node.previousElementSibling!.getBoundingClientRect().width +
            (e.key === "ArrowLeft" ? -30 : 30),
        );
      }}
    />
  );
}
