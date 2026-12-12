// The dedicated worker is terminated on timeout, including synchronous layout.
self.onmessage = async ({ data }: MessageEvent<string>) => {
  try {
    const { render } = await import("./vendor/pele.mjs");
    const { svg, links } = render(data);
    self.postMessage(!links.length && svg.length <= 512_000 ? svg : null);
  } catch {
    self.postMessage(null);
  }
};
