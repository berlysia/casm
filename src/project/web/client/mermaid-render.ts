// Executed in a dedicated worker so synchronous parsing and layout can be stopped.
export async function renderXml(source: string) {
  try {
    const { render } = await import("./vendor/pele.mjs");
    const { svg, links } = render(source);
    return !links.length && svg.length <= 512_000 ? svg : null;
  } catch {
    return null;
  }
}
