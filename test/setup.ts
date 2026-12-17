import { inSandbox } from "./requirements.ts";

// These lock tests use real process probes, even when ps is denied.
if (
  inSandbox(process.env) &&
  process.env.NODE_TEST_CONTEXT &&
  !/\/(state|project-watch)\.test\.ts$/.test(process.argv[1] ?? "")
) {
  await import("./sandbox-process.ts");
}
