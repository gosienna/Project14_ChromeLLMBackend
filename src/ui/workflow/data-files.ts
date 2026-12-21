// Workflow files (images, audio, PDFs, anything binary): turning script/app/upload input into
// Blobs, guessing types, and save/read/delete over the model's metadata plus store.ts's bytes.
// Used by the runtime (api.files, workflowApi.files), the Data tab and the file tools.

import { base64Bytes, bytesToBase64, guessMime } from "./file-bytes";
import { removeFileMeta, resolveFile, scopeFiles, upsertFileMeta, type FileMeta, type Scope, type Workflow } from "./model";
import type { ImportedApp } from "./portable";
import { deleteFileBlobs, getFileBlob, putFileBlob, saveWorkflow } from "./store";

export { base64Bytes, bytesToBase64, formatBytes, guessMime } from "./file-bytes";

/** An uploaded file's name as a component-style name: invalid characters become "_", the extension is kept. */
export function fileNameFor(raw: string): string {
  let name = raw.replace(/[^A-Za-z0-9_.-]/g, "_");
  if (!/^[A-Za-z_]/.test(name)) name = `_${name}`;
  if (name.length > 64) {
    const ext = /\.[A-Za-z0-9]{1,10}$/.exec(name)?.[0] ?? "";
    name = name.slice(0, 64 - ext.length) + ext;
  }
  return name;
}

export const isImage = (mime: string) => mime.startsWith("image/");

/**
 * A Blob from what a script, app or tool passes: a Blob, an ArrayBuffer, a typed array, a `data:`
 * URL, or a base64 string. `mime` overrides the data's own type.
 */
export function toBlob(data: unknown, mime?: string): Blob {
  if (data instanceof Blob) return mime && mime !== data.type ? new Blob([data], { type: mime }) : data;
  if (data instanceof ArrayBuffer) return new Blob([data], { type: mime ?? "" });
  if (ArrayBuffer.isView(data)) return new Blob([data as unknown as BlobPart], { type: mime ?? "" });
  if (typeof data === "string") {
    const m = /^data:([^;,]*)((?:;[^;,]*)*?)(;base64)?,(.*)$/s.exec(data);
    if (m) {
      const type = mime ?? m[1] ?? "";
      if (m[3]) return new Blob([base64Bytes(m[4]) as unknown as BlobPart], { type });
      return new Blob([decodeURIComponent(m[4])], { type });
    }
    return new Blob([base64Bytes(data) as unknown as BlobPart], { type: mime ?? "" });
  }
  throw new Error("File data must be a Blob, bytes, a data: URL or base64 text");
}

/** PNG, JPEG, GIF or WebP from the first bytes, or null. */
export function sniffImageMime(b: Uint8Array): "image/png" | "image/jpeg" | "image/gif" | "image/webp" | null {
  const at = (i: number, ...xs: number[]) => xs.every((x, k) => b[i + k] === x);
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return null;
}

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error ?? new Error("Could not read the file"));
    r.readAsDataURL(blob);
  });
}

/** What scripts, apps and the model see about a file. */
export function describeFile(f: FileMeta, scope: Scope) {
  return { name: f.name, mime: f.mime, size: f.size, scope: scope === "global" ? "global" : "private", updatedAt: new Date(f.updatedAt).toISOString() };
}

/**
 * Save a file: into the scope that already holds that name (a global file stays global), else
 * `scope`. upsertFileMeta checks the limits before changing anything; if storing the bytes fails,
 * the metadata change is undone.
 */
export async function saveFile(wf: Workflow, scope: Scope, name: string, blob: Blob, commit: () => void, opts: { exact?: boolean } = {}) {
  const target = (opts.exact ? undefined : resolveFile(wf, scope, name))?.scope ?? scope;
  const mime = guessMime(name, blob.type);
  const before = scopeFiles(wf, target).find((f) => f.name === name);
  const saved = before ? { ...before } : undefined;
  const meta = upsertFileMeta(wf, target, name, mime, blob.size);
  try {
    await putFileBlob(wf.id, meta.id, blob.type === mime ? blob : new Blob([blob], { type: mime }));
  } catch (e) {
    if (saved) Object.assign(meta, saved);
    else removeFileMeta(wf, target, name);
    throw e;
  }
  commit();
  return { file: meta, scope: target };
}

/** A visible file's metadata and bytes. */
export async function readFile(wf: Workflow, scope: Scope, name: string): Promise<{ file: FileMeta; scope: Scope; blob: Blob }> {
  const found = resolveFile(wf, scope, name);
  if (!found) throw new Error(`No file "${name}" is visible there`);
  const blob = await getFileBlob(wf.id, found.file.id);
  if (!blob) throw new Error(`The bytes of "${name}" are missing`);
  return { ...found, blob };
}

/** Delete a file from the scope it is visible in (private first). */
export async function deleteFile(wf: Workflow, scope: Scope, name: string, commit: () => void): Promise<void> {
  const found = resolveFile(wf, scope, name);
  if (!found) throw new Error(`No file "${name}" is visible there`);
  removeFileMeta(wf, found.scope, name);
  commit();
  await deleteFileBlobs(wf.id, [found.file.id]);
}

/** The bytes of some of a workflow's files as base64, by file id: what an export carries. */
export async function collectFiles(wf: Workflow, files: FileMeta[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const f of files) {
    const blob = await getFileBlob(wf.id, f.id);
    if (!blob) throw new Error(`The bytes of "${f.name}" are missing. Add the file again, or leave files out.`);
    out.set(f.id, bytesToBase64(new Uint8Array(await blob.arrayBuffer())));
  }
  return out;
}

/** Store imported files' bytes under a workflow, all or none. */
export async function putBlobs(wfId: string, blobs: ReadonlyMap<string, Blob>): Promise<void> {
  try {
    for (const [id, blob] of blobs) await putFileBlob(wfId, id, blob);
  } catch (e) {
    await deleteFileBlobs(wfId, [...blobs.keys()]).catch(() => {});
    throw e;
  }
}

/** Save an imported app: its files' bytes, then the app. A failed save leaves no bytes behind. */
export async function saveImported({ workflow, blobs }: Pick<ImportedApp, "workflow" | "blobs">): Promise<Workflow> {
  await putBlobs(workflow.id, blobs);
  try {
    return await saveWorkflow(workflow);
  } catch (e) {
    await deleteFileBlobs(workflow.id, [...blobs.keys()]).catch(() => {});
    throw e;
  }
}
