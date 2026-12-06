import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireKeyedLock, ensureState, isMissing } from "../../state.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const client = join(import.meta.dirname, "client");
const staticDir = join(import.meta.dirname, "static");
const defaultOutdir = join(root, ".web-dist");
const inputs = [
  client,
  staticDir,
  import.meta.filename,
  join(root, "tsconfig.json"),
  join(root, "package.json"),
  join(root, "pnpm-lock.yaml"),
];
const assetPath = /^\/assets\/[\w.-]+$/;
const generationName = /^build-[A-Za-z0-9]{6,}$/;
const stagingMaxAgeMs = 60 * 60 * 1000;
const contentTypes: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

type BuildOptions = { outdir?: string };
export type WebBuild = { dir: string; assets: Readonly<Record<string, string>> };

export async function buildWeb({ outdir = defaultOutdir }: BuildOptions = {}): Promise<WebBuild> {
  outdir = resolve(outdir);
  const { build } = await import("esbuild");
  mkdirSync(outdir, { recursive: true });
  const staging = mkdtempSync(join(outdir, ".build-"));
  const output = join(staging, "site");
  try {
    const app = join(staticDir, "app.js");
    const style = join(staticDir, "style.css");
    const { metafile } = await build({
      absWorkingDir: root,
      entryPoints: { app, style },
      tsconfig: join(client, "tsconfig.json"),
      format: "esm",
      bundle: true,
      splitting: true,
      minify: true,
      external: ["/vendor/*"],
      metafile: true,
      entryNames: "assets/[name]-[hash]",
      chunkNames: "assets/[name]-[hash]",
      assetNames: "assets/[name]-[hash]",
      outdir: output,
    });
    const assets: Record<string, string> = {};
    const entries = new Map<string, string>();
    for (const [file, { entryPoint }] of Object.entries(metafile.outputs)) {
      const path = "/" + relative(output, resolve(root, file)).split(sep).join("/");
      const type = contentTypes[extname(path)];
      if (!assetPath.test(path) || type === undefined)
        throw new Error(`Unexpected web asset: ${path}`);
      assets[path] = type;
      if (entryPoint !== undefined) entries.set(resolve(root, entryPoint), path);
    }
    const scriptPath = entries.get(app);
    const stylePath = entries.get(style);
    if (scriptPath === undefined || stylePath === undefined)
      throw new Error("Web build did not emit its script and stylesheet");
    const template = readFileSync(join(staticDir, "index.html"), "utf8");
    const scriptSrc = 'src="/app.js"';
    const styleHref = 'href="/style.css"';
    if (!template.includes(scriptSrc) || !template.includes(styleHref))
      throw new Error("Web index template is missing its script or stylesheet reference");
    const html = template
      .replace(scriptSrc, `src="${scriptPath}"`)
      .replace(styleHref, `href="${stylePath}"`);
    writeFileSync(join(output, "index.html"), html);
    writeFileSync(join(output, "manifest.json"), `${JSON.stringify(assets, null, 2)}\n`);

    return { dir: publishBuild(outdir, staging, output), assets };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function publishBuild(outdir: string, staging: string, output: string): string {
  const name = basename(staging).slice(1);
  const dir = join(outdir, name);
  const pointer = join(staging, "current");
  const current = join(outdir, "current");
  symlinkSync(name, pointer);

  // Serialize the swap and cleanup across processes so a publisher cannot remove another
  // publisher's new directory. Build work stays outside the lock.
  const lockDir = ensureState(join(outdir, ".publish"));
  mkdirSync(join(lockDir, "locks"), { recursive: true, mode: 0o700 });
  const release = acquireKeyedLock(lockDir, "web-build");
  try {
    let previous: string | undefined;
    try {
      previous = readlinkSync(current);
    } catch (error) {
      if (!isMissing(error as NodeJS.ErrnoException)) throw error;
    }
    renameSync(output, dir);
    renameSync(pointer, current);

    const cutoff = Date.now() - stagingMaxAgeMs;
    for (const entry of readdirSync(outdir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === name || entry.name === previous) continue;
      const path = join(outdir, entry.name);
      const mtime = entry.name.startsWith(".build-")
        ? statSync(path, { throwIfNoEntry: false })?.mtimeMs
        : undefined;
      if (generationName.test(entry.name) || (mtime !== undefined && mtime < cutoff))
        rmSync(path, { recursive: true, force: true });
    }
    return dir;
  } finally {
    release();
  }
}

function newestInput(path: string): number {
  const stat = statSync(path);
  if (!stat.isDirectory()) return stat.mtimeMs;
  return Math.max(0, ...readdirSync(path).map((name) => newestInput(join(path, name))));
}

function freshBuild(outdir: string): WebBuild | undefined {
  try {
    const dir = realpathSync(join(outdir, "current"));
    const newest = Math.max(...inputs.map(newestInput));
    const manifest = join(dir, "manifest.json");
    const fresh = (path: string) => {
      const stat = statSync(path, { throwIfNoEntry: false });
      return stat !== undefined && stat.isFile() && stat.mtimeMs >= newest;
    };
    if (!fresh(manifest) || !fresh(join(dir, "index.html"))) return;
    const assets = JSON.parse(readFileSync(manifest, "utf8")) as WebBuild["assets"] | null;
    if (assets === null || typeof assets !== "object" || Array.isArray(assets)) return;
    const files = Object.entries(assets);
    if (
      files.length === 0 ||
      !files.every(
        ([path, type]) =>
          assetPath.test(path) &&
          contentTypes[extname(path)] === type &&
          fresh(join(dir, path.slice(1))),
      )
    )
      return;
    return { dir, assets };
  } catch (error) {
    if (error instanceof SyntaxError || isMissing(error as NodeJS.ErrnoException)) return;
    throw error;
  }
}

const pendingBuilds = new Map<string, Promise<WebBuild>>();

export async function ensureWebBuild({
  outdir = defaultOutdir,
}: BuildOptions = {}): Promise<WebBuild> {
  outdir = resolve(outdir);
  const fresh = freshBuild(outdir);
  if (fresh !== undefined) return fresh;
  const pending = pendingBuilds.get(outdir);
  if (pending !== undefined) return pending;
  const built = buildWeb({ outdir });
  pendingBuilds.set(outdir, built);
  try {
    return await built;
  } finally {
    pendingBuilds.delete(outdir);
  }
}

if (import.meta.main) await buildWeb();
