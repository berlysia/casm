import { ensureWebBuild } from "../../src/project/web/build.ts";

export default async function globalSetup(): Promise<void> {
  await ensureWebBuild();
}
