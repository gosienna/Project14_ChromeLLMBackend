// Build a Chrome Web Store zip. The archive root is the extension (manifest.json at the top),
// not a dist/ folder. Run `npm run fetch:webllm-libs` first so model libraries are inside the package.
//
//   node scripts/pack.mjs             -> release/local-llm-<version>.zip (Web Store upload; no "key")
//   node scripts/pack.mjs --unpacked  -> release/chrome-llm-platform-<version>-unpacked.zip (GitHub
//                                        Release download for Load unpacked; the dev OAuth client and
//                                        drive.config.json dev.key, when set, so the id is stable)

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const unpacked = process.argv.includes("--unpacked");
const manifest = JSON.parse(readFileSync(join(root, "src/manifest.json"), "utf8"));

const permissions = [...(manifest.permissions ?? []), ...(manifest.optional_permissions ?? [])];
if (permissions.includes("debugger")) {
  console.error("refusing to pack: the debugger permission cannot ship (Chrome drops it when optional, and it is outside the extension's purpose)");
  process.exit(1);
}
if ((manifest.host_permissions ?? []).length) {
  console.error("refusing to pack: required host_permissions must stay empty");
  process.exit(1);
}

const libs = join(root, "vendor/webllm-libs");
const wasm = existsSync(libs) ? readdirSync(libs).filter((f) => f.endsWith(".wasm")) : [];
if (!wasm.length) {
  console.error("vendor/webllm-libs has no .wasm files. Run `npm run fetch:webllm-libs` before packing, so the store package contains no remote code.");
  process.exit(1);
}

// Google Drive sign-in config: OAuth client ids and the dev build's public key only. Anything that
// looks like a secret must never be in it (a "Chrome Extension" OAuth client has no secret).
const driveConfig = join(root, "drive.config.json");
if (existsSync(driveConfig)) {
  const cfg = JSON.parse(readFileSync(driveConfig, "utf8"));
  const bad = [];
  for (const [k, v] of Object.entries(cfg)) {
    if (k === "//") continue;
    if (k === "hosts") {
      // Public folder ids and names: reading a folder still takes the Drive sharing its owner set.
      for (const [i, h] of (Array.isArray(v) ? v : [v]).entries()) {
        if (!h || typeof h !== "object" || Object.keys(h).some((f) => f !== "folderId" && f !== "name") || !/^[A-Za-z0-9_-]{10,200}$/.test(h.folderId ?? "")) bad.push(`hosts[${i}]`);
      }
      continue;
    }
    if (k !== "store" && k !== "dev") bad.push(k);
    else for (const [f, x] of Object.entries(v ?? {})) {
      if (f === "clientId" && (x === "" || /^[\w-]+\.apps\.googleusercontent\.com$/.test(x))) continue;
      if (f === "key" && k === "dev" && (x === "" || /^[A-Za-z0-9+/=]+$/.test(x))) continue;
      bad.push(`${k}.${f}`);
    }
  }
  if (!unpacked && !cfg.store?.clientId) {
    console.warn("note: drive.config.json has no store.clientId, so this package has no oauth2 and no identity permission: Google Drive is off in the store build.");
  }
  if (bad.length) {
    console.error(`refusing to pack: drive.config.json may hold only store.clientId, dev.clientId and dev.key (an OAuth client id, a public key); found ${bad.join(", ")}. Never put a client secret, key file or token there.`);
    process.exit(1);
  }
}

// The gallery config: an https origin and a path, nothing else (it becomes externally_connectable).
const galleryConfig = join(root, "gallery.config.json");
if (existsSync(galleryConfig)) {
  const g = JSON.parse(readFileSync(galleryConfig, "utf8"));
  const extra = Object.keys(g).filter((k) => !["//", "origin", "path"].includes(k));
  const okOrigin = typeof g.origin === "string" && /^https:\/\/[a-z0-9.-]+$/.test(g.origin);
  const okPath = typeof g.path === "string" && /^\/([\w.-]+\/)*$/.test(g.path);
  if (extra.length || !okOrigin || !okPath) {
    console.error(`refusing to pack: gallery.config.json needs an https "origin" (no path) and a "path" that starts and ends with "/"${extra.length ? `; unknown keys: ${extra.join(", ")}` : ""}`);
    process.exit(1);
  }
}

const built = spawnSync(process.execPath, ["scripts/build.mjs", ...(unpacked ? [] : ["--store"])], { cwd: root, stdio: "inherit" });
if (built.status !== 0) process.exit(built.status ?? 1);

const dist = join(root, "dist");
if (!existsSync(join(dist, "ui/privacy.html"))) {
  console.error("dist/ui/privacy.html is missing");
  process.exit(1);
}

const outDir = join(root, "release");
mkdirSync(outDir, { recursive: true });
const zip = join(outDir, unpacked ? `chrome-llm-platform-${manifest.version}-unpacked.zip` : `local-llm-${manifest.version}.zip`);
rmSync(zip, { force: true });
// -X strips extra file attributes so the archive is just the extension files.
const packed = spawnSync("zip", ["-r", "-X", zip, "."], { cwd: dist, stdio: "inherit" });
if (packed.status !== 0) process.exit(packed.status ?? 1);

const mb = statSync(zip).size / 2 ** 20;
console.log(`packed ${zip} (${mb.toFixed(1)} MB)`);
if (mb > 2048) {
  console.error("zip is over the Chrome Web Store 2 GB limit");
  process.exit(1);
}
