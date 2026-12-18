// PDF text for backends that can't read PDFs. Loaded with a dynamic import, so the chat pages
// only fetch pdf.js once a PDF is attached. The legacy build covers the extension's minimum Chrome.

import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";

let configured = false;

/** The PDF's page count and its text, page by page. */
export async function pdfText(bytes: Uint8Array): Promise<{ pages: number; text: string }> {
  if (!configured) {
    // Bundled by scripts/build.mjs next to the pages; a module worker on the extension's own origin.
    pdfjs.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL("ui/pdf.worker.js");
    configured = true;
  }
  // pdf.js takes ownership of the buffer it is given: pass a copy so the caller keeps its bytes.
  const task = pdfjs.getDocument({ data: bytes.slice(), useSystemFonts: false, disableFontFace: true });
  try {
    const doc = await task.promise;
    const out: string[] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      let line = "";
      const lines: string[] = [];
      for (const item of content.items) {
        if (!("str" in item)) continue;
        line += item.str;
        if (item.hasEOL) {
          lines.push(line);
          line = "";
        }
      }
      if (line) lines.push(line);
      out.push(`--- page ${n} ---\n${lines.join("\n").trim()}`);
      page.cleanup();
    }
    return { pages: doc.numPages, text: out.join("\n\n") };
  } finally {
    // Frees the document and its worker.
    void task.destroy();
  }
}
