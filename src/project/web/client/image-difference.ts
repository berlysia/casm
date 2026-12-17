import { useEffect, useState } from "react";

// Where two pictures differ, as bands of rows. Rows past the shorter picture count as different.
export type Band = { top: number; bottom: number };
// height is the taller picture's. Without bands the widths differ, so rows cannot be matched.
export type Difference = { width: number; height: number; bands?: Band[] };

const STRIP = 256;
// Differences closer than this many rows read as one place.
const GAP = 24;

// Adds the rows from top on that differ between two strips of RGBA pixels.
export function addRows(
  bands: Band[],
  before: Uint8ClampedArray,
  after: Uint8ClampedArray,
  width: number,
  top: number,
) {
  const stride = width * 4;
  for (let start = 0, y = top; start < before.length; start += stride, y++) {
    let i = start;
    while (i < start + stride && before[i] === after[i]) i++;
    if (i < start + stride) addBand(bands, y, y + 1);
  }
}

export function addBand(bands: Band[], top: number, bottom: number) {
  const last = bands.at(-1);
  if (last && top - last.bottom <= GAP) last.bottom = bottom;
  else bands.push({ top, bottom });
}

async function load(url: string) {
  const image = new Image();
  image.src = url;
  await image.decode();
  return image;
}

async function compare(urls: [string, string], signal: AbortSignal): Promise<Difference> {
  const [before, after] = await Promise.all([load(urls[0]), load(urls[1])]);
  const width = before.naturalWidth;
  const height = Math.max(before.naturalHeight, after.naturalHeight);
  if (after.naturalWidth !== width) return { width, height };
  const shared = Math.min(before.naturalHeight, after.naturalHeight);
  const bands: Band[] = [];
  // Strips keep a tall sheet within a phone's canvas limits.
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = STRIP;
  const context = canvas.getContext("2d", { willReadFrequently: true })!;
  const pixels = (image: HTMLImageElement, top: number, rows: number) => {
    context.clearRect(0, 0, width, STRIP);
    context.drawImage(image, 0, -top);
    return context.getImageData(0, 0, width, rows).data;
  };
  for (let top = 0; top < shared; top += STRIP) {
    const rows = Math.min(STRIP, shared - top);
    addRows(bands, pixels(before, top, rows), pixels(after, top, rows), width, top);
    // Let the page answer between strips.
    await new Promise((resolve) => setTimeout(resolve));
    signal.throwIfAborted();
  }
  if (shared < height) addBand(bands, shared, height);
  return { width, height, bands };
}

// null while comparing; "failed" when a picture cannot be read.
export function useDifference(before?: string, after?: string): Difference | "failed" | null {
  const [found, setFound] = useState<Difference | "failed" | null>(null);
  useEffect(() => {
    if (!before || !after) return;
    const stop = new AbortController();
    setFound(null);
    compare([before, after], stop.signal).then(
      (difference) => !stop.signal.aborted && setFound(difference),
      () => !stop.signal.aborted && setFound("failed"),
    );
    return () => stop.abort();
  }, [before, after]);
  return found;
}
