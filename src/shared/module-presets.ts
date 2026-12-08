// Module presets: pinned CDN builds of common libraries (classic/UMD only), with their usage notes
// and task tools. A preset only fills in the Add form; nothing downloads until the user (or an
// approved module_add) asks for it.

import type { ModuleTool } from "./modules";

export interface ModulePreset {
  name: string;
  version: string;
  description: string;
  usage: string;
  global: string;
  /** Downloaded and run in this order. */
  urls: string[];
  tools: ModuleTool[];
  codeTool: boolean;
}

const pagesParam = { type: "array", items: { type: "integer", minimum: 1 }, description: "1-based page numbers (default: all, at most 200)" };
const pdfData = { type: "string", description: "The PDF as base64 (a data: URL works too)" };

export const MODULE_PRESETS: ModulePreset[] = [
  {
    name: "three",
    version: "0.159.0",
    description: "three.js: 3D graphics with WebGL (scenes, meshes, lights, cameras).",
    usage:
      "Global THREE (r159). In an app: new THREE.WebGLRenderer({ canvas }) on a <canvas>, a Scene, a PerspectiveCamera, meshes such as new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16), new THREE.MeshStandardMaterial({ color })) and lights, then renderer.render(scene, camera) in requestAnimationFrame. In three_run: const canvas = document.createElement(\"canvas\"); canvas.width = 512; canvas.height = 512; const renderer = new lib.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true }); build the scene, render once and `return canvas` to get a PNG. Addons (OrbitControls, loaders) are not included.",
    global: "THREE",
    urls: ["https://cdn.jsdelivr.net/npm/three@0.159.0/build/three.min.js"],
    tools: [],
    codeTool: true,
  },
  {
    name: "pdfjs",
    version: "3.11.174",
    description: "PDF.js: read and render PDFs (text, metadata, pages to canvas).",
    usage:
      "Global pdfjsLib. const doc = await pdfjsLib.getDocument({ data: bytes }).promise; doc.numPages; const page = await doc.getPage(n); (await page.getTextContent()).items.map((i) => i.str); render: const vp = page.getViewport({ scale: 1.5 }); canvas.width = vp.width; canvas.height = vp.height; await page.render({ canvasContext: canvas.getContext(\"2d\"), viewport: vp }).promise. It runs on the main thread (no worker), so large PDFs are slow. It reads PDFs; use pdflib to change them.",
    global: "pdfjsLib",
    // The worker file first: it defines globalThis.pdfjsWorker, and PDF.js then uses its
    // main-thread "fake worker" (the sandbox can't start blob: workers).
    urls: ["https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js", "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js"],
    tools: [
      {
        name: "pdf_extract_text",
        description: "Extract the text of a PDF, page by page. Returns { pages, text: [{ page, text }] }.",
        parameters: { type: "object", properties: { data: pdfData, pages: pagesParam }, required: ["data"] },
        code: `const doc = await lib.getDocument({ data: fromBase64(args.data), isEvalSupported: false }).promise;
const wanted = Array.isArray(args.pages) && args.pages.length ? args.pages : Array.from({ length: doc.numPages }, (_, i) => i + 1);
const text = [];
for (const n of wanted.slice(0, 200)) {
  if (n < 1 || n > doc.numPages) continue;
  const content = await (await doc.getPage(n)).getTextContent();
  text.push({ page: n, text: content.items.map((i) => i.str + (i.hasEOL ? "\\n" : "")).join("") });
}
return { pages: doc.numPages, text };`,
      },
      {
        name: "pdf_info",
        description: "A PDF's page count, page sizes (points) and document metadata (title, author…).",
        parameters: { type: "object", properties: { data: pdfData }, required: ["data"] },
        code: `const doc = await lib.getDocument({ data: fromBase64(args.data), isEvalSupported: false }).promise;
const meta = await doc.getMetadata().catch(() => null);
const sizes = [];
for (let n = 1; n <= Math.min(doc.numPages, 50); n++) {
  const vp = (await doc.getPage(n)).getViewport({ scale: 1 });
  sizes.push({ page: n, width: Math.round(vp.width), height: Math.round(vp.height) });
}
return { pages: doc.numPages, info: meta?.info ?? {}, sizes };`,
      },
    ],
    codeTool: false,
  },
  {
    name: "pdflib",
    version: "1.17.1",
    description: "pdf-lib: create and edit PDFs (merge, add text and images, reorder or remove pages, fill forms).",
    usage:
      "Global PDFLib. const doc = await PDFLib.PDFDocument.load(bytes) (or PDFDocument.create()); const font = await doc.embedFont(PDFLib.StandardFonts.Helvetica); const page = doc.getPage(0); page.drawText(\"Hi\", { x: 50, y: 700, size: 18, font, color: PDFLib.rgb(0, 0, 0) }); merge: const pages = await out.copyPages(src, src.getPageIndices()); pages.forEach((p) => out.addPage(p)); doc.removePage(i); const bytes = await doc.save() (Uint8Array). PDF coordinates start at the bottom left, in points.",
    global: "PDFLib",
    urls: ["https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js"],
    tools: [
      {
        name: "pdf_merge",
        description: "Merge PDFs in the given order. Returns { data: base64 PDF, pages }.",
        parameters: { type: "object", properties: { files: { type: "array", items: pdfData, minItems: 1, description: "PDFs as base64, in order" } }, required: ["files"] },
        code: `const out = await lib.PDFDocument.create();
for (const f of args.files) {
  const src = await lib.PDFDocument.load(fromBase64(f));
  for (const p of await out.copyPages(src, src.getPageIndices())) out.addPage(p);
}
return { data: toBase64(await out.save()), pages: out.getPageCount() };`,
      },
      {
        name: "pdf_add_text",
        description: "Write text onto a PDF page. Returns { data: base64 PDF }.",
        parameters: {
          type: "object",
          properties: {
            data: pdfData,
            text: { type: "string" },
            page: { type: "integer", minimum: 1, description: "1-based page (default 1)" },
            x: { type: "number", description: "Points from the left (default 50)" },
            y: { type: "number", description: "Points from the bottom (default 50)" },
            size: { type: "number", description: "Font size (default 12)" },
            color: { type: "string", description: "Hex color like #cc0000 (default black)" },
          },
          required: ["data", "text"],
        },
        code: `const doc = await lib.PDFDocument.load(fromBase64(args.data));
const page = doc.getPage(Math.max(0, Math.min(doc.getPageCount() - 1, (args.page ?? 1) - 1)));
const font = await doc.embedFont(lib.StandardFonts.Helvetica);
const hex = /^#?([0-9a-f]{6})$/i.exec(args.color ?? "")?.[1] ?? "000000";
const c = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
page.drawText(String(args.text), { x: args.x ?? 50, y: args.y ?? 50, size: args.size ?? 12, font, color: lib.rgb(c[0], c[1], c[2]) });
return { data: toBase64(await doc.save()) };`,
      },
    ],
    codeTool: true,
  },
  {
    name: "chartjs",
    version: "4.4.1",
    description: "Chart.js: bar, line, pie, scatter and other charts on a canvas.",
    usage:
      "Global Chart. new Chart(canvas, { type: \"bar\", data: { labels, datasets: [{ label, data }] }, options }). For a still image set options.animation = false and options.responsive = false, give the canvas a width and height, then canvas.toDataURL().",
    global: "Chart",
    urls: ["https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.js"],
    tools: [
      {
        name: "chart_render_png",
        description: "Render a Chart.js chart to a PNG. `config` is a Chart.js config ({ type, data, options }). Returns a data: URL.",
        parameters: {
          type: "object",
          properties: {
            config: { type: "object", description: "Chart.js config: { type, data: { labels, datasets }, options }" },
            width: { type: "integer", minimum: 50, maximum: 2000, description: "Pixels (default 800)" },
            height: { type: "integer", minimum: 50, maximum: 2000, description: "Pixels (default 500)" },
          },
          required: ["config"],
        },
        code: `const canvas = document.createElement("canvas");
canvas.width = args.width ?? 800;
canvas.height = args.height ?? 500;
const config = args.config ?? {};
const options = { ...(config.options ?? {}), animation: false, responsive: false, devicePixelRatio: 1 };
const chart = new lib(canvas, { ...config, options });
chart.draw();
const url = canvas.toDataURL("image/png");
chart.destroy();
return url;`,
      },
    ],
    codeTool: false,
  },
];

export const findPreset = (name: string) => MODULE_PRESETS.find((p) => p.name === name);
