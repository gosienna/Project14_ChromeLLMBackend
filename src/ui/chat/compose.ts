// What a chat turn sends for its attachments (pure, unit-tested): images and audio as their own
// parts, PDFs natively where the backend reads them, and everything else as text blocks ahead of
// the user's words, so text files and SVG work on every backend.

import type { ChatMessage, FileInput, ImageInput, ImageMime, Modality } from "../../shared/protocol";

interface Base {
  name: string;
  /** Bytes of the original file. */
  size: number;
}

export type Attachment =
  | (Base & { kind: "image"; mimeType: ImageMime; data: string; /** Object URL; the chat revokes it. */ url: string })
  | (Base & { kind: "audio"; /** 16 kHz mono WAV, base64. */ data: string; seconds: number; url: string })
  | (Base & { kind: "pdf"; data: string; pages: number; /** Text pdf.js found, for backends that can't read PDFs. */ text: string })
  | (Base & { kind: "text"; text: string; /** Cut at MAX_TEXT_CHARS. */ truncated: boolean });

/** Characters kept from one text file. */
export const MAX_TEXT_CHARS = 200_000;

/** Extensions read as text when the browser gives no text/* type. */
const TEXT_EXT = new Set([
  "txt", "md", "markdown", "csv", "tsv", "json", "jsonl", "xml", "svg", "html", "htm", "css", "js", "mjs", "cjs", "ts", "tsx", "jsx",
  "py", "rb", "go", "rs", "java", "kt", "c", "h", "cc", "cpp", "hpp", "cs", "swift", "php", "sh", "bash", "zsh", "sql", "yaml", "yml",
  "toml", "ini", "cfg", "conf", "env", "log", "tex", "bib", "rst", "srt", "vtt", "graphql", "proto", "lua", "r", "m", "scala", "dart", "vue", "svelte",
]);

/** The file picker's `accept`: images, audio, PDF and text files. */
export const ACCEPT = ["image/*", "audio/*", "application/pdf", "text/*", ".pdf", ...[...TEXT_EXT].map((e) => `.${e}`)].join(",");

const ext = (name: string) => name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";

/** What a dropped or picked file becomes, by type and name; null when the chat can't use it. */
export function kindOf(file: { name: string; type: string }): Attachment["kind"] | null {
  const t = file.type.toLowerCase();
  const e = ext(file.name);
  // SVG is an image type, but it goes to the model as its source text.
  if (t === "image/svg+xml" || e === "svg") return "text";
  if (t.startsWith("image/")) return "image";
  if (t.startsWith("audio/") || (["wav", "mp3", "m4a", "ogg", "oga", "opus", "flac", "aac"].includes(e) && !t.startsWith("video/"))) return "audio";
  if (t === "application/pdf" || e === "pdf") return "pdf";
  if (t.startsWith("text/") || /(json|xml|javascript|typescript|yaml|x-sh|sql|csv)/.test(t) || TEXT_EXT.has(e)) return "text";
  return null;
}

/** Whether decoded bytes look like binary rather than text (a NUL in the first 8 KB). */
export const looksBinary = (bytes: Uint8Array) => bytes.subarray(0, 8192).includes(0);

/** A text file's contents, cut to MAX_TEXT_CHARS. */
export function capText(text: string): { text: string; truncated: boolean } {
  return text.length > MAX_TEXT_CHARS ? { text: text.slice(0, MAX_TEXT_CHARS), truncated: true } : { text, truncated: false };
}

const attr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

function fileBlock(a: Attachment & { kind: "text" | "pdf" }): string {
  const meta = a.kind === "pdf" ? ` pages="${a.pages}"` : a.truncated ? ` truncated="true"` : "";
  const body = a.kind === "pdf" && !a.text.trim() ? "(No text found in this PDF: it may be scanned images.)" : a.text;
  return `<file name="${attr(a.name)}"${meta}>\n${body}\n</file>`;
}

/** Whether `a` goes to a backend that reads `inputs` as text (inlined) rather than as its own part. */
export const sentAsText = (a: Attachment, inputs: readonly Modality[]) => a.kind === "text" || (a.kind === "pdf" && !inputs.includes("pdf"));

/** The user turn for `text` with `items` attached, for a backend that reads `inputs`. */
export function composeInput(text: string, items: Attachment[], inputs: readonly Modality[]): ChatMessage {
  const blocks = items.filter((a): a is Attachment & { kind: "text" | "pdf" } => sentAsText(a, inputs)).map(fileBlock);
  const images: ImageInput[] = items.flatMap((a) => (a.kind === "image" ? [{ mimeType: a.mimeType, data: a.data }] : []));
  const files: FileInput[] = items.flatMap((a): FileInput[] =>
    a.kind === "audio" ? [{ mimeType: "audio/wav", data: a.data, name: a.name.replace(/\.[^.]+$/, "") + ".wav" }]
    : a.kind === "pdf" && !sentAsText(a, inputs) ? [{ mimeType: "application/pdf", data: a.data, name: a.name }]
    : []);
  return {
    role: "user",
    content: [...blocks, text].filter(Boolean).join("\n\n"),
    ...(images.length ? { images } : {}),
    ...(files.length ? { files } : {}),
  };
}

/** What a chip says the item is, and how it will be sent. */
export function describe(a: Attachment, inputs: readonly Modality[]): { detail: string; warn?: string } {
  const kb = (n: number) => (n >= 1_048_576 ? `${(n / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
  switch (a.kind) {
    case "image":
      return { detail: kb(a.size), ...(inputs.includes("image") ? {} : { warn: "This backend can't read images; sending will fail." }) };
    case "audio": {
      const s = Math.round(a.seconds);
      return { detail: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`, ...(inputs.includes("audio") ? {} : { warn: "This backend can't hear audio; sending will fail." }) };
    }
    case "pdf":
      return { detail: inputs.includes("pdf") ? `${a.pages} p · sent as PDF` : `${a.pages} p · sent as text` };
    case "text":
      return { detail: a.truncated ? `${kb(a.size)} · cut to ${MAX_TEXT_CHARS / 1000}k chars` : kb(a.size) };
  }
}
