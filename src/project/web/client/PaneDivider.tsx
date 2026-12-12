import { useRef } from "react";

// Keep the flexible thread column usable even after the window shrinks.
export function PaneDivider({ side }: { side: "list" | "main" }) {
  const origin = useRef(0);
  const variable = side === "list" ? "listWidth" : "mainWidth";
  const label = side === "list" ? "スレッド一覧" : "調整役";
  const min = side === "list" ? 210 : 300;
  const max = side === "list" ? 330 : 540;
  function resize(handle: HTMLDivElement, width: number) {
    const grid = handle.parentElement!;
    const other = grid.querySelector(side === "list" ? ".pane-main" : ".pane-list")!;
    const available = grid.clientWidth - other.clientWidth - 26 - 380;
    const target = Math.max(min, Math.min(width, max, available));
    grid.dataset[variable] = String(Math.round(target / 30) * 30);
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
        delete e.currentTarget.parentElement!.dataset[variable];
      }}
      onKeyDown={(e) => {
        const node = e.currentTarget;
        if (e.key === "Enter") {
          delete node.parentElement!.dataset[variable];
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
