import type { TestEvent } from "node:test/reporters";

export default async function* report(source: AsyncIterable<TestEvent>) {
  const counts = new Map<string, number>();
  let marked = 0;
  for await (const event of source) {
    if (event.type !== "test:pass" || !event.data.skip) continue;
    const reason = event.data.skip === true ? "unspecified" : event.data.skip;
    if (reason.startsWith("needs ")) marked++;
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  for (const [reason, count] of [...counts].sort()) yield `skip ${reason}: ${count}\n`;
  yield `skipped for missing requirements: ${marked}\n`;
}
