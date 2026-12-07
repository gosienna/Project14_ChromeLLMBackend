// Download and read workflow and step files in the extension's pages.

import type { Workflow } from "./model";
import { exportStep, exportWorkflow, fileName, importStep, importWorkflow, stepFileName, type ImportedStep } from "./portable";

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

export function downloadStep(wf: Workflow, stepId: string) {
  const step = wf.steps.find((s) => s.id === stepId);
  if (!step) throw new Error("No such step");
  download(stepFileName(step), exportStep(wf, stepId));
}

export async function readWorkflowFile(file: File): Promise<Workflow> {
  return importWorkflow(await file.text());
}

export async function readStepFile(file: File): Promise<ImportedStep> {
  return importStep(await file.text());
}
