// Download and read workflow files in the extension's pages.

import type { Workflow } from "./model";
import { exportWorkflow, fileName, importWorkflow } from "./portable";

export function downloadWorkflow(wf: Workflow) {
  const blob = new Blob([JSON.stringify(exportWorkflow(wf), null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName(wf);
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export async function readWorkflowFile(file: File): Promise<Workflow> {
  return importWorkflow(await file.text());
}
