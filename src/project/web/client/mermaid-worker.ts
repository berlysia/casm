import { renderXml } from "./mermaid-render.ts";

self.addEventListener("message", async ({ data }: MessageEvent<string>) => {
  const svg = await renderXml(data);
  // Dedicated workers have no targetOrigin argument.
  self.postMessage(svg, {});
});
