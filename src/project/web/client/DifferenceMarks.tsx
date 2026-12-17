import type { Difference } from "./image-difference.ts";

// Room around a band, in picture pixels, so the outline does not cover what differs.
const ROOM = 8;

// Laid over a picture that fills its positioned parent. Rows count from the top at the picture's
// own scale, so a mark sits on the same rows of either side; the parent clips rows the shorter
// picture does not have.
export function DifferenceMarks({ difference }: { difference: Difference | undefined }) {
  if (!difference?.bands?.length) return null;
  const { width, height, bands } = difference;
  return (
    <svg className="difference-marks" viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      {bands.map(({ top, bottom }) => {
        const y = Math.max(0, top - ROOM);
        return <rect key={top} y={y} width={width} height={Math.min(height, bottom + ROOM) - y} />;
      })}
    </svg>
  );
}
