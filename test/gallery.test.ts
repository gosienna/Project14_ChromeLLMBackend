import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseGalleryMessage, underGallery, type GalleryConfig } from "../src/shared/gallery";
import { appEntryBlock } from "../src/ui/workflow/app-meta";
import { importWorkflow } from "../src/ui/workflow/portable";

const cfg: GalleryConfig = { origin: "https://gosienna.github.io", path: "/Project14_ChromeLLMBackend/" };
const base = "https://gosienna.github.io/Project14_ChromeLLMBackend/";

describe("underGallery", () => {
  it("takes only the gallery's origin and path", () => {
    expect(underGallery(`${base}index.html`, cfg)).toBe(true);
    expect(underGallery(`${base}gallery/a.workflow.json`, cfg)).toBe(true);
    for (const bad of [
      "https://gosienna.github.io/other-repo/index.html",
      "https://gosienna.github.io/Project14_ChromeLLMBackendX/index.html",
      "http://gosienna.github.io/Project14_ChromeLLMBackend/index.html",
      "https://evil.github.io/Project14_ChromeLLMBackend/index.html",
      "https://user:pw@gosienna.github.io/Project14_ChromeLLMBackend/index.html",
      "not a url",
      undefined,
    ]) expect(underGallery(bad, cfg)).toBe(false);
  });
});

describe("parseGalleryMessage", () => {
  it("accepts ping and open-workflow for a gallery file", () => {
    expect(parseGalleryMessage({ type: "ping" }, cfg)).toEqual({ type: "ping" });
    expect(parseGalleryMessage({ type: "open-workflow", url: `${base}gallery/a.workflow.json#x` }, cfg)).toEqual({ type: "open-workflow", url: `${base}gallery/a.workflow.json` });
  });

  it("refuses anything else", () => {
    for (const bad of [
      null, "ping", [], { type: "ping", extra: 1 }, { type: "install" },
      { type: "open-workflow" },
      { type: "open-workflow", url: "https://example.com/a.workflow.json" },
      { type: "open-workflow", url: `${base}index.html` },
      { type: "open-workflow", url: `${base}a.workflow.json`, code: "x" },
      { type: "open-workflow", url: 42 },
    ]) expect(parseGalleryMessage(bad, cfg)).toBeNull();
  });
});

describe("docs/gallery", () => {
  const dir = join(import.meta.dirname, "..", "docs", "gallery");
  const index = JSON.parse(readFileSync(join(dir, "index.json"), "utf8")) as { workflows: string[] };

  it("lists exactly the workflow files in the folder", () => {
    expect([...index.workflows].sort()).toEqual(readdirSync(dir).filter((f) => f.endsWith(".workflow.json")).sort());
  });

  it.each(index.workflows)("%s imports and has an app to open", (file) => {
    const wf = importWorkflow(readFileSync(join(dir, file), "utf8"));
    expect(wf.untrusted).toBe(true);
    expect(wf.app?.icon).toBeTruthy();
    expect(appEntryBlock(wf)).not.toBeNull();
  });

  it("extension-ids.json holds extension ids or nothing", () => {
    const ids = JSON.parse(readFileSync(join(dir, "extension-ids.json"), "utf8")) as Record<string, string>;
    expect(Object.keys(ids).filter((k) => k !== "//").sort()).toEqual(["store", "unpacked"]);
    for (const k of ["store", "unpacked"]) expect(ids[k]).toMatch(/^([a-p]{32})?$/);
  });
});
