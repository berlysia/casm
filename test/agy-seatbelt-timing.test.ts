import { test } from "node:test";
import { measureSeatbelt } from "./agy-seatbelt-timing.ts";

test("macOS agy Seatbelt preflight timing", (t) => {
  const result = measureSeatbelt();
  if (!result) return t.skip("needs macOS host Seatbelt");
  const { count, median, max } = result;
  t.diagnostic(
    `AGY_SEATBELT n=${count} median_ms=${median.toFixed(2)} max_ms=${max.toFixed(2)}`,
  );
});
