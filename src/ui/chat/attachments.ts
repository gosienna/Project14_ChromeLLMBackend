// Image input for a chat composer, shared by the playground and the workflow chat: the Add image
// button, paste and drop, downscaling and base64 encoding, and the thumbnail tray above the box.

import { IMAGE_MIME_TYPES, MAX_IMAGE_BASE64, MAX_IMAGES_PER_MESSAGE, type ImageInput, type ImageMime } from "../../shared/protocol";
import { h } from "../dom";

export interface Attachment extends ImageInput {
  /** Object URL of the (possibly downscaled) image; the caller revokes it once shown. */
  url: string;
  name: string;
}

/** Long edge cap; larger images are downscaled before upload (providers resize them anyway). */
const MAX_EDGE = 1568;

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
  return { mimeType: blob.type as ImageMime, data, url: URL.createObjectURL(blob), name: file.name };
}

const TEXT_ONLY = "This backend reads text only. Pick a cloud provider or Chrome's built-in model for images.";

export class Attachments {
  /** Goes in the composer's `above`. */
  readonly tray = h("div", { class: "pg-tray", hidden: true });
  private fileInput = h("input", { type: "file", accept: IMAGE_MIME_TYPES.join(","), multiple: true, hidden: true, onchange: () => {
    void this.add([...(this.fileInput.files ?? [])]);
    this.fileInput.value = "";
  } });
  /** Goes in the composer's `left`: the Add image button and its hidden file input. */
  readonly controls: Node[] = [h("button", { type: "button", onclick: () => this.fileInput.click() }, "Add image"), this.fileInput];
  private items: Attachment[] = [];
  private acceptsImages = false;

  constructor(private onError: (message: string) => void) {}

  /** Images pasted into `input`, and files dropped anywhere on `dropTarget`, are attached. */
  bind(input: HTMLTextAreaElement, dropTarget: EventTarget) {
    input.addEventListener("paste", (e) => {
      const files = [...(e.clipboardData?.files ?? [])];
      if (files.some((f) => f.type.startsWith("image/"))) {
        e.preventDefault();
        void this.add(files);
      }
    });
    dropTarget.addEventListener("dragover", (e) => {
      if ((e as DragEvent).dataTransfer?.types.includes("Files")) e.preventDefault();
    });
    dropTarget.addEventListener("drop", (e) => {
      const files = [...((e as DragEvent).dataTransfer?.files ?? [])];
      if (!files.length) return;
      e.preventDefault();
      void this.add(files);
    });
  }

  /** Whether the current backend reads images; attaching still works, with a warning. */
  setAccepts(on: boolean) {
    this.acceptsImages = on;
    (this.controls[0] as HTMLElement).title = on ? "" : TEXT_ONLY;
    this.render();
  }

  get count() {
    return this.items.length;
  }

  /** The attached images, removed from the tray. Their object URLs now belong to the caller. */
  take(): Attachment[] {
    const out = this.items;
    this.items = [];
    this.render();
    return out;
  }

  /** Drop everything attached (and revoke the URLs). */
  clear() {
    for (const a of this.items) URL.revokeObjectURL(a.url);
    this.items = [];
    this.render();
  }

  async add(files: File[]) {
    const images = files.filter((f) => f.type.startsWith("image/"));
    if (!images.length) return;
    const room = MAX_IMAGES_PER_MESSAGE - this.items.length;
    for (const f of images.slice(0, room)) {
      try {
        this.items.push(await readImage(f));
      } catch (e) {
        this.onError((e as Error).message);
      }
    }
    if (images.length > room) this.onError(`Up to ${MAX_IMAGES_PER_MESSAGE} images per message`);
    this.render();
  }

  private render() {
    this.tray.replaceChildren(...this.items.map((a, i) => h("figure", { class: "pg-thumb" },
      h("img", { src: a.url, alt: a.name }),
      h("button", { type: "button", class: "pg-remove", "aria-label": `Remove ${a.name}`, onclick: () => {
        URL.revokeObjectURL(a.url);
        this.items.splice(i, 1);
        this.render();
      } }, "×"))));
    this.tray.hidden = !this.items.length;
    const warn = this.items.length > 0 && !this.acceptsImages;
    this.tray.classList.toggle("pg-tray-warn", warn);
    if (warn) this.tray.append(h("p", { class: "small warn" }, "This backend reads text only; sending images will fail."));
  }
}

/** The user bubble's image strip. */
export const imageStrip = (images: Attachment[]) => h("div", { class: "pg-images" }, ...images.map((i) => h("img", { src: i.url, alt: i.name })));

/** The images as the protocol sends them. */
export const imageInputs = (images: Attachment[]): ImageInput[] => images.map(({ mimeType, data }) => ({ mimeType, data }));
