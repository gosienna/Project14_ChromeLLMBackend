// Bundles the extension with esbuild. All code (including engine runtimes and .wasm files)
// is bundled; output is readable, not minified, per Chrome Web Store policy.
//
//   node scripts/build.mjs           -> dist/
//   node scripts/build.mjs --test    -> dist-test/ (localhost host permissions + test hooks)
//   node scripts/build.mjs --live    -> dist-live/ (as --test, with real timeouts and api.anthropic.com, for e2e/live.spec.ts)
//   node scripts/build.mjs --watch

import * as esbuild from "esbuild";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const live = process.argv.includes("--live");
const test = live || process.argv.includes("--test");
const watch = process.argv.includes("--watch");
const store = process.argv.includes("--store");
const out = join(root, live ? "dist-live" : test ? "dist-test" : "dist");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const manifest = JSON.parse(readFileSync(join(root, "src/manifest.json"), "utf8"));

// Google Drive config (drive.config.json): public values only (pack.mjs checks).
const driveConfig = existsSync(join(root, "drive.config.json")) ? JSON.parse(readFileSync(join(root, "drive.config.json"), "utf8")) : {};
// Host repos every install lists. Test builds list none, so the e2e tests start from a clean Drive view.
const driveHosts = test ? [] : (driveConfig.hosts ?? []).filter((h) => /^[A-Za-z0-9_-]{10,200}$/.test(h?.folderId ?? "")).map((h) => ({ folderId: h.folderId, name: String(h.name ?? "Host repo").slice(0, 200) }));

// The public workflow gallery (gallery.config.json): the only website that may message the
// extension (externally_connectable). Test builds use a local one, served by the e2e web server.
const galleryFile = existsSync(join(root, "gallery.config.json")) ? JSON.parse(readFileSync(join(root, "gallery.config.json"), "utf8")) : null;
const gallery = test ? { origin: "http://localhost:8791", path: "/" } : galleryFile && { origin: galleryFile.origin, path: galleryFile.path };

const define = {
  __GALLERY__: JSON.stringify(JSON.stringify(gallery ?? { origin: "null", path: "/" })),
  __DRIVE_HOSTS__: JSON.stringify(JSON.stringify(driveHosts)),
  __TEST__: String(test),
  __LIVE__: String(live),
  __VERSION__: JSON.stringify(manifest.version),
};

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const common = {
  bundle: true,
  minify: false,
  sourcemap: test ? "inline" : false,
  target: "chrome116",
  logLevel: "info",
  legalComments: "none",
  define,
};

// Content scripts must be classic scripts (IIFE).
const iife = [
  { in: "src/bridge/bridge.ts", out: "bridge", define: {} },
  { in: "src/polyfill/polyfill.ts", out: "polyfill", define: { __OVERRIDE_NATIVE__: "false" } },
  { in: "src/polyfill/polyfill.ts", out: "polyfill-override", define: { __OVERRIDE_NATIVE__: "true" } },
  // Page blocks: registered for the URL patterns of the user's active page blocks.
  { in: "src/page-overlay/overlay.ts", out: "page-overlay", define: {} },
  // Injected into pages by the playground's browser tools, and the custom-tool sandbox page.
  { in: "src/ui/tools/a11y-injected.ts", out: "ui/a11y-injected", define: {} },
  { in: "src/ui/tool-sandbox.ts", out: "ui/tool-sandbox", define: {} },
  { in: "src/ui/app-sandbox.ts", out: "ui/app-sandbox", define: {} },
].map((e) => ({
  ...common,
  entryPoints: [e.in],
  outfile: join(out, `${e.out}.js`),
  format: "iife",
  define: { ...define, ...e.define },
}));

// Extension pages and the worker are ES modules; engines are code-split and loaded lazily.
const esm = {
  ...common,
  entryPoints: {
    background: "src/background/router.ts",
    "offscreen/host": "src/offscreen/host.ts",
    "ui/options": "src/ui/options.ts",
    "ui/site": "src/ui/site.ts",
    "ui/skills": "src/ui/skills.ts",
    "ui/sidepanel": "src/ui/sidepanel.ts",
    "ui/consent": "src/ui/consent.ts",
    "ui/mic": "src/ui/mic.ts",
    // pdf.js's worker, for PDF text in the chat (ui/chat/pdf-text.ts); legacy build for Chrome 116.
    "ui/pdf.worker": "node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs",
    "ui/playground": "src/ui/playground.ts",
    "ui/workflows": "src/ui/workflows.ts",
    "ui/drive": "src/ui/drive.ts",
    "ui/workflow": "src/ui/workflow/entry.ts",
    "ui/page-block": "src/ui/workflow/page-block.ts",
    "ui/apps": "src/ui/apps.ts",
  },
  outdir: out,
  format: "esm",
  splitting: true,
  chunkNames: "chunks/[name]-[hash]",
  // Node-only branches inside engine libraries.
  external: ["fs", "path", "url", "os", "crypto", "worker_threads", "module", "sharp", "onnxruntime-node"],
  loader: { ".wasm": "file" },
};

function copyStatic() {
  const m = structuredClone(manifest);
  m.version = manifest.version;
  // Google Drive sign-in: the OAuth client ids are public (they ship in every manifest); the
  // unpacked dev build also gets the public "key" that fixes its extension id. Test builds use a
  // fake Drive and get neither. The store package (pack.mjs) builds with --store: no "key".
  const client = store ? driveConfig.store : driveConfig.dev ?? driveConfig.store;
  if (!test && client?.clientId) {
    m.oauth2 = { client_id: client.clientId, scopes: ["https://www.googleapis.com/auth/drive.file"] };
    if (!store && client.key) m.key = client.key;
  } else if (!test) {
    // No OAuth client: Drive sign-in is off (GoogleDrive.configured() is false), so don't declare
    // `identity` either; reviewers flag a permission the build can't use. Test builds keep it (fake Drive).
    m.optional_permissions = (m.optional_permissions ?? []).filter((p) => p !== "identity");
  }
  // The gallery page may ping the extension and hand it a gallery workflow link (background/gallery.ts).
  // A match pattern has no port, so the test build allows localhost; the worker checks the origin.
  if (gallery) m.externally_connectable = { matches: [test ? "http://localhost/*" : `${gallery.origin}${gallery.path}*`] };
  if (test) {
    m.name += " (test)";
    // Its permission prompt can't be clicked headless.
    m.permissions.push("nativeMessaging");
    m.optional_permissions = m.optional_permissions.filter((p) => p !== "nativeMessaging");
    m.host_permissions = ["http://localhost/*", "http://127.0.0.1/*", ...(live ? ["https://api.anthropic.com/*"] : [])];
  }
  writeFileSync(join(out, "manifest.json"), JSON.stringify(m, null, 2));
  cpSync(join(root, "src/icons"), join(out, "icons"), { recursive: true });
  cpSync(join(root, "src/offscreen/host.html"), join(out, "offscreen/host.html"));
  for (const page of ["options", "site", "sidepanel", "consent", "playground", "tool-sandbox", "workflows", "workflow", "app-sandbox", "skills", "page-block", "drive", "apps", "mic"]) cpSync(join(root, `src/ui/${page}.html`), join(out, `ui/${page}.html`));
  cpSync(join(root, "docs/privacy.html"), join(out, "ui/privacy.html"));
  cpSync(join(root, "src/ui/style.css"), join(out, "ui/style.css"));
  // KaTeX for math in playground replies: its stylesheet (unminified) and the woff2 fonts it uses first.
  const katex = join(root, "node_modules/katex/dist");
  mkdirSync(join(out, "ui/katex/fonts"), { recursive: true });
  cpSync(join(katex, "katex.css"), join(out, "ui/katex/katex.css"));
  for (const f of readdirSync(join(katex, "fonts"))) if (f.endsWith(".woff2")) cpSync(join(katex, "fonts", f), join(out, "ui/katex/fonts", f));

  // Engine runtimes: served from the extension, never from a CDN.
  const nm = join(root, "node_modules");
  mkdirSync(join(out, "vendor/ort"), { recursive: true });
  for (const f of ["ort-wasm-simd-threaded.jsep.mjs", "ort-wasm-simd-threaded.jsep.wasm"]) {
    cpSync(join(nm, "onnxruntime-web/dist", f), join(out, "vendor/ort", f));
  }
  mkdirSync(join(out, "vendor/wllama"), { recursive: true });
  cpSync(join(nm, "@wllama/wllama/esm/wasm/wllama.wasm"), join(out, "vendor/wllama/wllama.wasm"));
  const libs = join(root, "vendor/webllm-libs");
  if (existsSync(libs)) cpSync(libs, join(out, "vendor/webllm-libs"), { recursive: true });
  else console.warn("! vendor/webllm-libs missing: run `npm run fetch:webllm-libs` to bundle WebLLM model libraries");
}

if (watch) {
  const ctxs = await Promise.all([...iife, esm].map((o) => esbuild.context(o)));
  copyStatic();
  await Promise.all(ctxs.map((c) => c.watch()));
  console.log(`watching -> ${out}`);
} else {
  await Promise.all([...iife, esm].map((o) => esbuild.build(o)));
  copyStatic();
  console.log(`built ${pkg.name} ${manifest.version} -> ${out}`);
}
