// Attachments for a chat composer, shared by the playground and the workflow chat: the Attach and
// Record buttons, paste and drop, reading each file into what the model gets (images downscaled,
// audio re-encoded to 16 kHz WAV, PDFs with their text, text files decoded), and the tray above
// the box. What a turn sends is composeInput's job (compose.ts).

import { IMAGE_MIME_TYPES, MAX_IMAGE_BASE64, MAX_FILE_BASE64, MAX_IMAGES_PER_MESSAGE, type ImageMime, type Modality } from "../../shared/protocol";
import { WAV_RATE, encodeWav } from "../../shared/wav";
import { h } from "../dom";
import { inPanel } from "../embed";
import { ACCEPT, capText, composeInput, describe, kindOf, looksBinary, type Attachment } from "./compose";

export type { Attachment } from "./compose";

/** Long edge cap; larger images are downscaled before upload (providers resize them anyway). */
const MAX_EDGE = 1568;
/** Attachments per message, of every kind together. */
const MAX_ITEMS = MAX_IMAGES_PER_MESSAGE;
/** Longest audio: 5 minutes of 16 kHz WAV fits MAX_FILE_BASE64. */
export const MAX_AUDIO_SECONDS = 300;

const isMime = (t: string): t is ImageMime => (IMAGE_MIME_TYPES as readonly string[]).includes(t);

function toBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).slice(String(r.result).indexOf(",") + 1));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

async function readImage(file: File): Promise<Attachment> {
  let blob: Blob = file;
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error(`${file.name} is not an image this browser can read`);
  });
  const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
  if (scale < 1 || !isMime(file.type)) {
    const canvas = new OffscreenCanvas(Math.round(bitmap.width * scale), Math.round(bitmap.height * scale));
    canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    blob = await canvas.convertToBlob({ type: file.type === "image/png" ? "image/png" : "image/jpeg", quality: 0.9 });
    if (blob.size * 1.37 > MAX_IMAGE_BASE64) blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
  }
  bitmap.close();
  const data = await toBase64(blob);
  if (data.length > MAX_IMAGE_BASE64) throw new Error(`${file.name} is too large (max ~5 MB)`);
  return { kind: "image", mimeType: blob.type as ImageMime, data, url: URL.createObjectURL(blob), name: file.name, size: file.size };
}

/** Any audio the browser decodes, as 16 kHz mono WAV (stereo is mixed down by the render). */
async function readAudio(blob: Blob, name: string): Promise<Attachment> {
  const decoded = await new OfflineAudioContext(1, 1, WAV_RATE).decodeAudioData(await blob.arrayBuffer()).catch(() => {
    throw new Error(`${name} is not audio this browser can decode`);
  });
  if (decoded.duration > MAX_AUDIO_SECONDS) throw new Error(`${name} is too long (max ${MAX_AUDIO_SECONDS / 60} minutes)`);
  const ctx = new OfflineAudioContext(1, Math.max(1, Math.ceil(decoded.duration * WAV_RATE)), WAV_RATE);
  const src = ctx.createBufferSource();
  src.buffer = decoded;
  src.connect(ctx.destination);
  src.start();
  const rendered = await ctx.startRendering();
  const wav = new Blob([encodeWav(rendered.getChannelData(0), WAV_RATE)], { type: "audio/wav" });
  const data = await toBase64(wav);
  if (data.length > MAX_FILE_BASE64) throw new Error(`${name} is too large`);
  return { kind: "audio", data, seconds: decoded.duration, url: URL.createObjectURL(wav), name, size: blob.size };
}

async function readPdf(file: File): Promise<Attachment> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const { pdfText } = await import("./pdf-text");
  const { pages, text } = await pdfText(bytes).catch(() => {
    throw new Error(`${file.name} is not a PDF this browser can read`);
  });
  const data = await toBase64(file);
  if (data.length > MAX_FILE_BASE64) throw new Error(`${file.name} is too large (max ~10 MB)`);
  return { kind: "pdf", data, pages, text, name: file.name, size: file.size };
}

async function readText(file: File): Promise<Attachment> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (looksBinary(bytes)) throw new Error(`${file.name} doesn't look like a text file`);
  return { kind: "text", ...capText(new TextDecoder().decode(bytes)), name: file.name, size: file.size };
}

declare const __TEST__: boolean;

const ICON: Record<Attachment["kind"], string> = { image: "🖼", audio: "🎵", pdf: "📄", text: "📝" };

export class Attachments {
  /** Goes in the composer's `above`. */
  readonly tray = h("div", { class: "pg-tray", hidden: true });
  private fileInput = h("input", { type: "file", accept: ACCEPT, multiple: true, hidden: true, onchange: () => {
    void this.add([...(this.fileInput.files ?? [])]);
    this.fileInput.value = "";
  } });
  private recordButton = h("button", { type: "button", title: "Record from the microphone", onclick: () => void this.toggleRecording() }, "🎙 Record");
  /** Goes in the composer's `left`/`more`: Attach, Record and the hidden file input. */
  readonly controls: Node[] = [
    h("button", { type: "button", title: "Images, audio, PDF, text, code or SVG files", onclick: () => this.fileInput.click() }, "Attach"),
    this.recordButton,
    this.fileInput,
  ];
  private items: Attachment[] = [];
  private reading = 0;
  private inputs: Modality[] = ["text"];
  private recorder: MediaRecorder | null = null;

  constructor(private onError: (message: string) => void) {
    // e2e: the echo engine reads everything; this lets a test send as to a text-only backend.
    if (__TEST__) (globalThis as Record<string, unknown>).__attachments = this;
  }

  /** Files pasted into `input`, and files dropped anywhere on `dropTarget` while this chat is `shown`, are attached. */
  bind(input: HTMLTextAreaElement, dropTarget: EventTarget, shown: () => boolean = () => true) {
    input.addEventListener("paste", (e) => {
      const files = [...(e.clipboardData?.files ?? [])];
      if (files.some((f) => kindOf(f))) {
        e.preventDefault();
        void this.add(files);
      }
    });
    dropTarget.addEventListener("dragover", (e) => {
      if (shown() && (e as DragEvent).dataTransfer?.types.includes("Files")) e.preventDefault();
    });
    dropTarget.addEventListener("drop", (e) => {
      const files = [...((e as DragEvent).dataTransfer?.files ?? [])];
      if (!files.length || !shown()) return;
      e.preventDefault();
      void this.add(files);
    });
  }

  /** What the current backend reads besides text; attaching still works, with a warning per item. */
  setAccepts(inputs: Modality[]) {
    this.inputs = inputs;
    this.render();
  }

  get count() {
    return this.items.length;
  }

  /** The user turn for `text` with everything attached, for the current backend; the tray empties. */
  take(text: string) {
    const items = this.items;
    this.items = [];
    this.render();
    return { items, input: composeInput(text, items, this.inputs) };
  }

  /** Drop everything attached (and revoke the URLs). */
  clear() {
    for (const u of attachmentUrls(this.items)) URL.revokeObjectURL(u);
    this.items = [];
    this.render();
  }

  async add(files: File[]) {
    const usable = files.filter((f) => kindOf(f));
    for (const f of files) if (!kindOf(f)) this.onError(`${f.name}: the chat takes images, audio, PDF and text files`);
    const room = MAX_ITEMS - this.items.length - this.reading;
    if (usable.length > room) this.onError(`Up to ${MAX_ITEMS} attachments per message`);
    // Read in parallel, attach in the order the files came.
    const read = await Promise.all(usable.slice(0, Math.max(0, room)).map((f) => this.read(f, f.name)));
    this.items.push(...read.filter((a): a is Attachment => a !== null));
    this.render();
  }

  private async read(blob: Blob, name: string, kind = kindOf({ name, type: blob.type })): Promise<Attachment | null> {
    this.reading++;
    this.render();
    try {
      const file = blob instanceof File ? blob : new File([blob], name, { type: blob.type });
      return kind === "image" ? await readImage(file) : kind === "audio" ? await readAudio(file, name) : kind === "pdf" ? await readPdf(file) : await readText(file);
    } catch (e) {
      this.onError((e as Error).message);
      return null;
    } finally {
      this.reading--;
    }
  }

  /** Record from the microphone; a second click stops, as does the 5-minute cap. */
  private async toggleRecording() {
    if (this.recorder) {
      this.recorder.stop();
      return;
    }
    if (this.items.length + this.reading >= MAX_ITEMS) return this.onError(`Up to ${MAX_ITEMS} attachments per message`);
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      if ((e as DOMException).name === "NotAllowedError" && inPanel()) {
        // Chrome shows no permission prompt in the side panel: ask once in a tab; the grant then covers the panel.
        void chrome.tabs.create({ url: chrome.runtime.getURL("ui/mic.html") });
        return this.onError("Allow the microphone in the tab that opened, then record again");
      }
      return this.onError((e as DOMException).name === "NotAllowedError"
        ? "Microphone blocked: allow it for this extension in Chrome's site settings"
        : `No microphone: ${(e as Error).message}`);
    }
    const chunks: Blob[] = [];
    const rec = new MediaRecorder(stream);
    const started = Date.now();
    const label = () => {
      const s = Math.floor((Date.now() - started) / 1000);
      this.recordButton.textContent = `■ Stop ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
      if (s >= MAX_AUDIO_SECONDS && rec.state === "recording") rec.stop();
    };
    const timer = setInterval(label, 250);
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.onstop = () => {
      clearInterval(timer);
      for (const t of stream.getTracks()) t.stop();
      this.recorder = null;
      this.recordButton.textContent = "🎙 Record";
      this.recordButton.classList.remove("recording");
      const when = new Date().toTimeString().slice(0, 5).replace(":", "");
      if (chunks.length) void this.read(new Blob(chunks, { type: rec.mimeType }), `Recording ${when}.wav`, "audio").then((a) => {
        if (a) this.items.push(a);
        this.render();
      });
    };
    this.recorder = rec;
    this.recordButton.classList.add("recording");
    label();
    rec.start(1000);
  }

  private render() {
    const warnings = new Set<string>();
    this.tray.replaceChildren(...this.items.map((a, i) => {
      const remove = h("button", { type: "button", class: "pg-remove", "aria-label": `Remove ${a.name}`, onclick: () => {
        for (const u of attachmentUrls([a])) URL.revokeObjectURL(u);
        this.items.splice(i, 1);
        this.render();
      } }, "×");
      const { detail, warn } = describe(a, this.inputs);
      if (warn) warnings.add(warn);
      if (a.kind === "image") return h("figure", { class: "pg-thumb", title: warn ?? "" }, h("img", { src: a.url, alt: a.name }), remove);
      return h("figure", { class: `pg-chip${warn ? " pg-chip-warn" : ""}`, title: warn ?? a.name, "data-kind": a.kind },
        h("span", { class: "pg-chip-icon", "aria-hidden": "true" }, ICON[a.kind]),
        h("span", { class: "pg-chip-text" }, h("span", { class: "pg-chip-name" }, a.name), h("span", { class: "small muted" }, detail)),
        remove);
    }));
    if (this.reading) this.tray.append(h("span", { class: "small muted pg-reading" }, `Reading ${this.reading} file${this.reading > 1 ? "s" : ""}…`));
    this.tray.hidden = !this.items.length && !this.reading;
    this.tray.classList.toggle("pg-tray-warn", warnings.size > 0);
    for (const w of warnings) this.tray.append(h("p", { class: "small warn" }, w));
  }
}

/** Object URLs an attachment holds (images and audio); the chat revokes them when it resets. */
export const attachmentUrls = (items: Attachment[]) => items.flatMap((a) => (a.kind === "image" || a.kind === "audio" ? [a.url] : []));

/** The user bubble's attachments: image thumbnails, audio players and file chips (not the inlined text). */
export function attachmentStrip(items: Attachment[]) {
  return h("div", { class: "pg-images" }, ...items.map((a) =>
    a.kind === "image" ? h("img", { src: a.url, alt: a.name })
    : a.kind === "audio" ? h("audio", { controls: true, src: a.url, title: a.name })
    : h("span", { class: "pg-chip pg-chip-sent", title: a.name }, h("span", { class: "pg-chip-icon", "aria-hidden": "true" }, ICON[a.kind]), h("span", { class: "pg-chip-name" }, a.name))));
}
