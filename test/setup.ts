import { inSandbox } from "./requirements.ts";

// These lock tests use real process probes, even when ps is denied.
if (
  process.env.NODE_TEST_CONTEXT &&
  inSandbox(process.env) &&
  !/\/(state|project-watch)\.test\.ts$/.test(process.argv[1] ?? "")
) {
  await import("./sandbox-process.ts");
}
