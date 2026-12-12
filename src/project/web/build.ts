import { spawnSync } from "node:child_process";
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
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireKeyedLock, ensureState, isMissing } from "../../state.ts";
import { webStaticHash } from "../runtime.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const client = join(import.meta.dirname, "client");
const staticDir = join(import.meta.dirname, "static");
const defaultOutdir = join(root, ".web-dist");
const inputs = [
  client,
  staticDir,
  join(import.meta.dirname, "../thread-state.ts"),
  join(import.meta.dirname, "../types.ts"),
  import.meta.filename,
  join(root, "tsconfig.json"),
  join(root, "package.json"),
  join(root, "pnpm-lock.yaml"),
];
const assetPath = /^\/assets\/[\w.-]+$/;
const generationName = /^build-[A-Za-z0-9]{6,}$/;
const generationGraceMs = 2 * 60 * 1000;
const stagingMaxAgeMs = 60 * 60 * 1000;
const contentTypes: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

type BuildOptions = { outdir?: string };
export type WebBuild = { dir: string; assets: Readonly<Record<string, string>> };

export async function buildWeb({ outdir = defaultOutdir }: BuildOptions = {}): Promise<WebBuild> {
  outdir = resolve(outdir);
  const staticHash = webStaticHash();
  const head = spawnSync("git", ["rev-parse", "--verify", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).stdout?.trim();
  const revision = head && /^[0-9a-f]{40,64}$/.test(head) ? head : "";
  const [{ build }, { default: postcss }, { default: tailwindcss }] = await Promise.all([
    import("esbuild"),
    import("postcss"),
    import("@tailwindcss/postcss"),
  ]);
  const appStyle = join(staticDir, "style.css");
  const cssProcessor = postcss([tailwindcss({ base: import.meta.dirname })]);
  mkdirSync(outdir, { recursive: true });
  const staging = mkdtempSync(join(outdir, ".build-"));
  const output = join(staging, "site");
  try {
    const app = join(client, "main.tsx");
    const worker = join(client, "mermaid-worker.ts");
    const diffStyle = fileURLToPath(import.meta.resolve("diff2html/bundles/css/diff2html.min.css"));
    const { metafile } = await build({
      absWorkingDir: root,
      entryPoints: { app, "mermaid-worker": worker, "diff-style": diffStyle },
      tsconfig: join(client, "tsconfig.json"),
      format: "esm",
      bundle: true,
      splitting: true,
      minify: true,
      metafile: true,
      entryNames: "assets/[name]-[hash]",
      chunkNames: "assets/[name]-[hash]",
      assetNames: "assets/[name]-[hash]",
      outdir: output,
      plugins: [
        {
          name: "tailwind-postcss",
          setup(builder) {
            builder.onLoad({ filter: /\.css$/ }, async (args) => {
              if (resolve(args.path) !== appStyle) return null;
              const source = readFileSync(args.path, "utf8");
              const processed = await cssProcessor.process(source, { from: args.path });
              return {
                contents: processed.css,
                loader: "css",
                resolveDir: dirname(args.path),
              };
            });
          },
        },
      ],
    });
    const assets: Record<string, string> = {};
    const entries = new Map<string, string>();
    let stylePath: string | undefined;
    for (const [file, { entryPoint, cssBundle }] of Object.entries(metafile.outputs)) {
      const path = "/" + relative(output, resolve(root, file)).split(sep).join("/");
      const type = contentTypes[extname(path)];
      if (!assetPath.test(path) || type === undefined)
        throw new Error(`Unexpected web asset: ${path}`);
      assets[path] = type;
      if (entryPoint !== undefined) {
        const entry = resolve(root, entryPoint);
        entries.set(entry, path);
        if (entry === app && cssBundle)
          stylePath = "/" + relative(output, resolve(root, cssBundle)).split(sep).join("/");
      }
    }
    const scriptPath = entries.get(app);
    const workerPath = entries.get(worker);
    if (!workerPath) throw new Error("Missing Mermaid worker");
    const diffStylePath = entries.get(diffStyle);
    if (scriptPath === undefined || stylePath === undefined || diffStylePath === undefined)
      throw new Error("Web build did not emit its script and stylesheet");
    const template = readFileSync(join(staticDir, "index.html"), "utf8");
    const scriptSrc = 'src="/app.js"';
    const styleHref = 'href="/style.css"';
    const diffHref = 'data-diff-css="/diff.css"';
    const stamp = 'data-static-hash="__STATIC_HASH__"';
    if (
      ![scriptSrc, styleHref, diffHref, stamp].every((placeholder) =>
        template.includes(placeholder),
      )
    )
      throw new Error("Web index template is missing a build placeholder");
    const html = template
      .replace(stamp, `data-static-hash="${staticHash}" data-revision="${revision}"`)
      .replace(scriptSrc, `src="${scriptPath}" data-mermaid-worker="${workerPath}"`)
      .replace(styleHref, `href="${stylePath}"`)
      .replace(diffHref, `data-diff-css="${diffStylePath}"`);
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
    // Give handlers that just resolved this generation time to read it after later swaps.
    const publishedAt = new Date();
    utimesSync(output, publishedAt, publishedAt);
    renameSync(output, dir);
    renameSync(pointer, current);

    const now = publishedAt.getTime();
    for (const entry of readdirSync(outdir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === name || entry.name === previous) continue;
      const generation = generationName.test(entry.name);
      if (!generation && !entry.name.startsWith(".build-")) continue;
      const maxAge = generation ? generationGraceMs : stagingMaxAgeMs;
      const path = join(outdir, entry.name);
      const mtime = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
      if (mtime !== undefined && mtime < now - maxAge)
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
    const index = join(dir, "index.html");
    if (!fresh(manifest) || !fresh(index)) return;
    if (!readFileSync(index, "utf8").includes(`data-static-hash="${webStaticHash()}"`)) return;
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
