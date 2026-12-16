// A status line in the conversation keeps its words clear of its number and time, inside its
// frame, and shows the thread's whole title.
import { expect, type Locator } from "@playwright/test";

type Box = { left: number; right: number; top: number; bottom: number };
type Fit = {
  title: { shown: number; whole: number } | null;
  frame: Box;
  stamp: Box | null;
  lines: Box[];
};

export async function expectRowFits(row: Locator, title: string) {
  await expect(row).toBeVisible();
  const fit = await row.evaluate((element): Fit => {
    const box = (rect: DOMRect): Box => ({
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
    });
    const body = element.querySelector<HTMLElement>(".sys-body")!;
    const text = element.querySelector<HTMLElement>(".sys-text")!;
    const stamp = element.querySelector<HTMLElement>(".row-stamp");
    const link = element.querySelector<HTMLElement>(".sys-thread-title");
    const range = document.createRange();
    range.selectNodeContents(text);
    return {
      title: link && { shown: link.clientWidth, whole: link.scrollWidth },
      frame: box(body.getBoundingClientRect()),
      stamp: stamp && box(stamp.getBoundingClientRect()),
      lines: [...range.getClientRects()].filter((r) => r.width > 0).map(box),
    };
  });
  await expect(row.locator(".sys-thread-title")).toHaveText(title);
  expect(fit.title, "the line links the thread").not.toBeNull();
  // Not cut to an ellipsis: the link is as wide as its whole title.
  expect(fit.title!.shown).toBeGreaterThanOrEqual(fit.title!.whole - 1);
  expect(fit.lines.length).toBeGreaterThan(0);
  if (fit.stamp) expect(fit.stamp.right).toBeLessThanOrEqual(fit.frame.right + 0.5);
  for (const line of fit.lines) {
    expect(line.left).toBeGreaterThanOrEqual(fit.frame.left - 0.5);
    expect(line.right).toBeLessThanOrEqual(fit.frame.right + 0.5);
    expect(line.bottom).toBeLessThanOrEqual(fit.frame.bottom + 0.5);
    if (!fit.stamp) continue;
    const apart =
      line.right <= fit.stamp.left + 0.5 ||
      line.bottom <= fit.stamp.top + 0.5 ||
      line.top >= fit.stamp.bottom - 0.5;
    expect(apart, `text ${JSON.stringify(line)} overlaps the time ${JSON.stringify(fit.stamp)}`).toBe(
      true,
    );
  }
}
