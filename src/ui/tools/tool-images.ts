// Images in a tool's result. A tool (get_page_image, or custom code) returns an image as a
// `data:image/...;base64,` string; the chat sends those to the model as images with the tool
// result, and the model's text gets a short placeholder instead of the base64. Scripts calling
// tools (api.callTool, api.tool) keep the data URLs. Pure, unit-tested.

import { IMAGE_MIME_TYPES, MAX_IMAGE_BASE64, MAX_IMAGES_PER_MESSAGE, type ImageInput, type ImageMime } from "../../shared/protocol";

const DATA_URL = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i;
/** How deep in a result to look for images. */
const MAX_DEPTH = 6;

/** The image in a data URL, if it is one the model can take. */
export function parseImageDataUrl(s: string): ImageInput | null {
  const m = DATA_URL.exec(s);
  if (!m) return null;
  const mimeType = m[1].toLowerCase() as ImageMime;
  if (!(IMAGE_MIME_TYPES as readonly string[]).includes(mimeType) || m[2].length > MAX_IMAGE_BASE64) return null;
  return { mimeType, data: m[2] };
}

export const imageDataUrl = (img: ImageInput) => `data:${img.mimeType};base64,${img.data}`;

/**
 * Take the images out of a tool's value: `text` is the value as the model reads it, with each
 * image replaced by a placeholder; `images` go with the result (at most MAX_IMAGES_PER_MESSAGE).
 */
export function splitToolImages(value: unknown): { text: string; images: ImageInput[] } {
  const images: ImageInput[] = [];
  const visit = (v: unknown, depth: number): unknown => {
    if (typeof v === "string") {
      if (!v.startsWith("data:image/")) return v;
      const img = parseImageDataUrl(v);
      if (!img) return v.length > 200 ? `[image data not attached: unsupported type or too large, ${v.length} chars]` : v;
      if (images.length >= MAX_IMAGES_PER_MESSAGE) {
        return `[image not attached: at most ${MAX_IMAGES_PER_MESSAGE} images per tool result]`;
      }
      images.push(img);
      return `[image ${images.length} (${img.mimeType}) attached to this tool result]`;
    }
    if (!v || typeof v !== "object" || depth >= MAX_DEPTH) return v;
    if (Array.isArray(v)) return v.map((x) => visit(x, depth + 1));
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, visit(x, depth + 1)]));
  };
  const stripped = visit(value, 0);
  const text = typeof stripped === "string" ? stripped : (JSON.stringify(stripped) ?? "null");
  return { text, images };
}
