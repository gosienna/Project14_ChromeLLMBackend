#!/usr/bin/env node
// App folders from the command line, on the same code the extension uses (src/ui/workflow/folder-format.ts):
//   node scripts/app-folder.mjs pack <app folder> [out.workflow.json] [--no-files]   a folder → a shareable app file
//   node scripts/app-folder.mjs unpack <file.workflow.json> <folder>    an app file → a new app folder
//   node scripts/app-folder.mjs guide [AGENTS.md]                        the guide a linked folder gets
// The app file is what Build → Export writes (with the binary files under files/, unless --no-files);
// the folder is what a linked workspace holds (see AGENTS.md there).

import { build } from "esbuild";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function loadFormat() {
  const out = await build({
    stdin: {
      contents: 'export * from "./folder-format"; export { agentsGuide } from "./block-api";',
      resolveDir: join(root, "src/ui/workflow"),
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    logLevel: "silent",
    define: { __TEST__: "false" },
  });
  const dir = mkdtempSync(join(tmpdir(), "app-folder-"));
  const file = join(dir, "folder-format.mjs");
  writeFileSync(file, out.outputFiles[0].text);
  try {
    return await import(pathToFileURL(file).href);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function walk(dir, base = dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".")) continue; // .runs, .git, .DS_Store
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, base, out);
    else out.push(relative(base, p).split(sep).join("/"));
  }
  return out;
}

const usage = () => {
  console.error("usage: app-folder.mjs pack <app folder> [out.workflow.json] [--no-files]\n       app-folder.mjs unpack <file.workflow.json> <folder>\n       app-folder.mjs guide [AGENTS.md]");
  process.exit(2);
};

const noFiles = process.argv.includes("--no-files");
const [cmd, a, b] = process.argv.slice(2).filter((x) => x !== "--no-files");
if (!cmd || (!a && cmd !== "guide")) usage();
const fmt = await loadFormat();

if (cmd === "pack") {
  const dir = resolve(a);
  const texts = new Map();
  const binaries = new Map();
  for (const p of walk(dir)) {
    const full = join(dir, p);
    if (p.split("/").slice(-2, -1)[0] === fmt.FILES_DIR) binaries.set(p, { size: statSync(full).size, mime: fmt.guessMime(p) });
    else texts.set(p, readFileSync(full, "utf8"));
  }
  const file = fmt.folderToExport({ texts, binaries }, noFiles ? undefined : (p) => readFileSync(join(dir, p)).toString("base64"));
  const out = resolve(b ?? `${fmt.slugify(file.workflow.name, "app")}.workflow.json`);
  writeFileSync(out, `${JSON.stringify(file, null, 2)}\n`);
  console.log(`Wrote ${relative(process.cwd(), out)}${binaries.size ? ` (${binaries.size} binary file${binaries.size === 1 ? "" : "s"} ${noFiles ? "left out" : "included"})` : ""}`);
} else if (cmd === "unpack") {
  if (!b) usage();
  const { workflow: wf, blobs, leftOut } = fmt.importApp(readFileSync(resolve(a), "utf8"));
  const dir = resolve(b);
  if (existsSync(dir) && readdirSync(dir).length) {
    console.error(`${b} is not empty`);
    process.exit(1);
  }
  const { entries, warnings } = fmt.toFolder(wf);
  for (const [p, e] of entries) {
    if (!("text" in e)) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), Buffer.from(await blobs.get(e.file.id).arrayBuffer()));
      continue;
    }
    let text = e.text;
    // A new app: the extension gives it an id when it finds the folder.
    if (p === fmt.APP_JSON) {
      const { id: _id, ...rest } = JSON.parse(text);
      text = `${JSON.stringify(rest, null, 2)}\n`;
    }
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  if (leftOut.length) console.warn(`warning: the app file left out: ${leftOut.join(", ")}`);
  for (const w of warnings) console.warn(`warning: ${w}`);
  console.log(`Wrote ${relative(process.cwd(), dir) || "."}/ (${entries.size} files)`);
} else if (cmd === "guide") {
  if (a) {
    writeFileSync(resolve(a), fmt.agentsGuide());
    console.log(`Wrote ${a}`);
  } else process.stdout.write(fmt.agentsGuide());
} else usage();
