// Download and read workflow and block files in the extension's pages.

import type { Workflow } from "./model";
import { exportBlock, exportWorkflow, fileName, importBlock, importWorkflow, blockFileName, type ImportedBlock } from "./portable";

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

export function downloadWorkflow(wf: Workflow) {
  download(fileName(wf), exportWorkflow(wf));
}

export function downloadBlock(wf: Workflow, blockId: string) {
  const block = wf.blocks.find((s) => s.id === blockId);
  if (!block) throw new Error("No such block");
  download(blockFileName(block), exportBlock(wf, blockId));
}

export async function readWorkflowFile(file: File): Promise<Workflow> {
  return importWorkflow(await file.text());
}

export async function readBlockFile(file: File): Promise<ImportedBlock> {
  return importBlock(await file.text());
}
