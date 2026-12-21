// Download and read workflow and block files in the extension's pages.

import { collectFiles } from "./data-files";
import { askIncludeFiles } from "./export-dialog";
import { allFiles, type FileMeta, type Workflow } from "./model";
import { exportBlock, exportWorkflow, fileName, importBlock, blockFileName, type ImportedBlock } from "./portable";

function download(name: string, json: unknown) {
  const blob = new Blob([JSON.stringify(json, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Download the app; one with files asks first whether to include them. */
export async function downloadWorkflow(wf: Workflow): Promise<void> {
  const files = allFiles(wf).map((f) => f.file);
  const include = await askIncludeFiles(wf.name, files, "Export");
  if (include === null) return;
  download(fileName(wf), exportWorkflow(wf, include ? await collectFiles(wf, files) : undefined));
}

/** Download one block; its files and the app's global ones go along if the user says so. */
export async function downloadBlock(wf: Workflow, blockId: string): Promise<void> {
  const block = wf.blocks.find((s) => s.id === blockId);
  if (!block) throw new Error("No such block");
  const files: FileMeta[] = [...(wf.files ?? []), ...(block.files ?? [])];
  const include = await askIncludeFiles(block.title, files, "Export");
  if (include === null) return;
  download(blockFileName(block), exportBlock(wf, blockId, include ? await collectFiles(wf, files) : undefined));
}

export async function readBlockFile(file: File): Promise<ImportedBlock> {
  return importBlock(await file.text());
}
