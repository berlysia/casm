import { ArrowDown } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";

export type ReadingPosition = {
  current: boolean;
  top: number;
  anchor?: string;
  offset: number;
  firstSeq?: number;
  restored?: boolean;
  reveal?: (seq: number) => void;
};

export function readingPosition(positions: Map<string, ReadingPosition>, id: string) {
  let position = positions.get(id);
  if (!position) {
    position = { current: true, top: 0, offset: 0 };
    positions.set(id, position);
  }
  return position;
}

export function rememberRow(el: HTMLElement, position: ReadingPosition) {
  position.top = el.scrollTop;
  delete position.anchor;
  const top = el.getBoundingClientRect().top;
  const rows = el.querySelectorAll<HTMLElement>("[data-row]");
  // The visible rows are chronological. Only measure log(n) rectangles during a scroll.
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (rows[mid]!.getBoundingClientRect().bottom <= top) lo = mid + 1;
    else hi = mid;
  }
  const row = rows[lo];
  if (row) {
    // A folded run names every line it holds. Its first name lasts while the run grows.
    position.anchor = row.dataset.row!.split(" ")[0]!;
    position.offset = row.getBoundingClientRect().top - top;
  }
}

export function ChatScroll({
  children,
  position,
  lead,
  footer,
}: {
  children: ReactNode;
  position: ReadingPosition;
  // Floats at the lower left, across from the way to the newest post.
  lead?: ReactNode;
  // Kept outside the scroll frame, between the conversation and the composer.
  footer?: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [away, setAway] = useState(!position.current);
  const geometry = useRef({ height: 0, content: 0, following: false });
  const align = useCallback(
    (force = false) => {
      const el = ref.current;
      if (!el) return;
      const height = el.clientHeight;
      const content = el.scrollHeight;
      const changed = height !== geometry.current.height || content !== geometry.current.content;
      const resume = !geometry.current.following;
      geometry.current = { height, content, following: position.current };
      if (!height) return; // display:none panes have no scroll geometry.
      if (position.current) {
        if (force || changed || resume) el.scrollTop = content;
      } else {
        const row =
          position.anchor && el.querySelector<HTMLElement>(`[data-row~="${position.anchor}"]`);
        if (row) {
          el.scrollTop +=
            row.getBoundingClientRect().top - el.getBoundingClientRect().top - position.offset;
        } else if (position.anchor) {
          // The query cache may have expired while another thread was open.
          position.current = true;
          el.scrollTop = content;
        } else {
          el.scrollTop = position.top;
        }
      }
      setAway(!position.current);
    },
    [position],
  );
  const restoreFrame = useRef<number | null>(null);
  const cancelRestore = useCallback(() => {
    if (restoreFrame.current !== null) cancelAnimationFrame(restoreFrame.current);
    restoreFrame.current = null;
  }, []);
  const layout = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const wasHidden = !geometry.current.height;
    align();
    if (!el.clientHeight) {
      cancelRestore();
    } else if (wasHidden) {
      // Rebuilding a display:none scroll frame can clamp the offset after the
      // layout effect even if the final dimensions haven't changed.
      restoreFrame.current = requestAnimationFrame(() => {
        restoreFrame.current = null;
        if (!el.clientHeight) return;
        align(true);
        if (
          !position.current &&
          position.top > 0 &&
          !el.scrollTop &&
          el.scrollHeight > el.clientHeight
        ) {
          position.current = true;
          align(true);
        }
      });
    }
  }, [align, cancelRestore, position]);
  useLayoutEffect(layout);
  useLayoutEffect(() => {
    const el = ref.current!;
    const observer = new ResizeObserver(layout);
    observer.observe(el);
    observer.observe(el.firstElementChild!);
    return () => {
      observer.disconnect();
      cancelRestore();
    };
  }, [layout, cancelRestore]);
  return (
    <>
      <div
        ref={ref}
        className="pane-scroll chat-scroll conversation-scroll"
        tabIndex={-1}
        onFocusCapture={cancelRestore}
        onPointerDownCapture={cancelRestore}
        onWheelCapture={cancelRestore}
        onKeyDownCapture={cancelRestore}
        onScroll={({ currentTarget: el }) => {
          if (!el.clientHeight || restoreFrame.current !== null) return;
          position.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          setAway(!position.current);
          if (!position.current) rememberRow(el, position);
        }}
      >
        <div className={lead ? "chat-back-room" : undefined}>{children}</div>
      </div>
      {(away || lead) && (
        <div className="chat-jump-wrap">
          {lead}
          {away && (
            <button
              type="button"
              className="btn-sm btn-primary chat-jump"
              onClick={() => {
                position.current = true;
                ref.current?.focus({ preventScroll: true });
                align(true);
              }}
            >
              <ArrowDown className="size-4" aria-hidden="true" />
              最新へ
            </button>
          )}
        </div>
      )}
      {footer}
    </>
  );
}
