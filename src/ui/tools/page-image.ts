// Images on a web page for the playground and workflow LLMs: list_page_images finds them,
// get_page_image gets one of them by one of three methods, chosen by the model (or "auto"):
//   dom        — draw the element on a canvas in the page and read it back. Exact pixels, but a
//                cross-origin image without CORS taints the canvas (SecurityError).
//   fetch      — download its URL again from this extension page: host access skips CORS, but the
//                request carries no cookies, and CSS-less things (canvas, video) have no URL.
//   screenshot — chrome.tabs.captureVisibleTab, cropped to the element: exactly what is shown,
//                overlays included; the tab is made active for the capture and the element
//                scrolled into view.
// Every result is re-encoded here to at most maxSize px and returned as a data: URL, which the
// chat sends to the model as an image (tool-images.ts) and scripts receive whole.

import { MAX_IMAGE_BASE64 } from "../../shared/protocol";
import { fetchRemoteImage, toBase64 } from "../../shared/remote-image";
import { assertRunnable, resolveTabId } from "./browser";

type Args = Record<string, unknown>;

export type ImageMethod = "dom" | "fetch" | "screenshot";
export type ImageKind = "img" | "canvas" | "video" | "svg" | "background" | "element";

/** What the page reports about an image element (or a URL / the viewport when there is none). */
export interface ImageInfo {
  kind: ImageKind | "url" | "viewport";
  src?: string;
  /** The img has a crossorigin attribute, so a CORS-enabled server leaves the canvas readable. */
  cors?: boolean;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const DEFAULT_MAX_SIZE = 1024;
const MAX_MAX_SIZE = 2048;
/** captureVisibleTab allows about two calls a second. */
const CAPTURE_GAP_MS = 600;
/** Re-encodes PNG when the result stays under this many base64 chars, else JPEG. */
const PNG_BUDGET = 1_500_000;

const fetchable = (src: string | undefined) => !!src && /^(https?|data|blob):/i.test(src);

/** Whether `src` loads from `pageOrigin` (data: and blob: count: the page owns them). */
export function isSameOrigin(src: string | undefined, pageOrigin: string): boolean {
  if (!src) return false;
  if (/^(data|blob):/i.test(src)) return true;
  try {
    return new URL(src).origin === pageOrigin;
  } catch {
    return false;
  }
}

/** The methods that can apply to an image, most likely to work first. */
export function autoOrder(info: ImageInfo, pageOrigin: string): ImageMethod[] {
  switch (info.kind) {
    case "viewport":
      return ["screenshot"];
    case "url":
      return fetchable(info.src) ? ["fetch"] : [];
    case "img":
      if (isSameOrigin(info.src, pageOrigin) || info.cors) return ["dom", "fetch", "screenshot"];
      return fetchable(info.src) ? ["fetch", "dom", "screenshot"] : ["dom", "screenshot"];
    case "canvas":
      return ["dom", "screenshot"];
    case "video":
      return isSameOrigin(info.src, pageOrigin) ? ["dom", "screenshot"] : ["screenshot", "dom"];
    case "background":
      return fetchable(info.src) ? ["fetch", "screenshot"] : ["screenshot"];
    default:
      return ["screenshot"];
  }
}

export const suggestMethod = (info: ImageInfo, pageOrigin: string): ImageMethod | undefined => autoOrder(info, pageOrigin)[0];

/** Fit width × height inside max × max, keeping the aspect ratio; never upscales. */
export function scaleTo(width: number, height: number, max: number): { width: number; height: number } {
  const scale = Math.min(1, max / Math.max(width, height, 1));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * The part of a capture an element covers: `rect` in CSS px of the viewport, `scale` capture px per
 * CSS px, clipped to the capture's `size`. Null when nothing of it is on screen.
 */
export function cropRect(rect: Rect, scale: number, size: { width: number; height: number }): Rect | null {
  const x0 = Math.max(0, Math.floor(rect.x * scale));
  const y0 = Math.max(0, Math.floor(rect.y * scale));
  const x1 = Math.min(size.width, Math.ceil((rect.x + rect.width) * scale));
  const y1 = Math.min(size.height, Math.ceil((rect.y + rect.height) * scale));
  if (x1 - x0 < 1 || y1 - y0 < 1) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** A src as the model reads it: inline data is long and is not the image it asked for. */
export const shownSrc = (src: string | undefined) => (src && src.startsWith("data:") ? `${src.slice(0, src.indexOf(",") + 1)}… (inline, ${src.length} chars)` : src);

const num = (v: unknown, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};

// ---- In the page ------------------------------------------------------------------
// Each runs through chrome.scripting.executeScript, so it must be self-contained.

interface PageTarget {
  index?: number;
  ref?: string;
  selector?: string;
}

interface RawImage {
  index: number;
  kind: ImageKind;
  src?: string;
  alt?: string;
  naturalWidth?: number;
  naturalHeight?: number;
  box: Rect;
  inViewport: boolean;
  cors?: boolean;
}

/** Find and number the page's images (img, canvas, video, svg, CSS backgrounds). */
function pageListImages(limit: number, visibleOnly: boolean, scanCap: number) {
  const ATTR = "data-llm-image";
  for (const el of document.querySelectorAll(`[${ATTR}]`)) el.removeAttribute(ATTR);
  const vw = innerWidth;
  const vh = innerHeight;
  const out: RawImage[] = [];
  const seen = new Set<Element>();
  let total = 0;
  const bgUrl = (el: Element) => /url\(["']?(.*?)["']?\)/.exec(getComputedStyle(el).backgroundImage)?.[1];
  const add = (el: Element, kind: ImageKind, src?: string) => {
    if (seen.has(el)) return;
    seen.add(el);
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return;
    const style = getComputedStyle(el);
    if (style.visibility === "hidden" || style.display === "none") return;
    const inViewport = r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw;
    if (visibleOnly && !inViewport) return;
    total++;
    if (out.length >= limit) return;
    const index = out.length;
    el.setAttribute(ATTR, String(index));
    const item: RawImage = { index, kind, box: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }, inViewport };
    if (src) item.src = src;
    if (el instanceof HTMLImageElement) {
      item.alt = el.alt.slice(0, 160);
      item.naturalWidth = el.naturalWidth;
      item.naturalHeight = el.naturalHeight;
      if (el.crossOrigin !== null) item.cors = true;
    } else if (el instanceof HTMLVideoElement) {
      item.naturalWidth = el.videoWidth;
      item.naturalHeight = el.videoHeight;
    } else if (el instanceof HTMLCanvasElement) {
      item.naturalWidth = el.width;
      item.naturalHeight = el.height;
    }
    const label = el.getAttribute("aria-label") ?? el.getAttribute("title");
    if (!item.alt && label) item.alt = label.slice(0, 160);
    out.push(item);
  };
  for (const el of document.querySelectorAll("img, canvas, video, svg")) {
    if (el instanceof SVGSVGElement && el.parentElement?.closest("svg")) continue;
    if (el instanceof HTMLImageElement) add(el, "img", el.currentSrc || el.src);
    else if (el instanceof HTMLVideoElement) add(el, "video", el.currentSrc || el.src || undefined);
    else add(el, el instanceof HTMLCanvasElement ? "canvas" : "svg");
  }
  let scanned = 0;
  for (const el of document.body?.querySelectorAll("*") ?? []) {
    if (++scanned > scanCap) break;
    if (seen.has(el)) continue;
    const url = bgUrl(el);
    if (url) add(el, "background", new URL(url, document.baseURI).href);
  }
  return { url: location.href, origin: location.origin, viewport: { width: vw, height: vh }, total, images: out };
}

type PageOp =
  | { op: "resolve" }
  | { op: "dom"; maxSize: number }
  | { op: "reveal" }
  | { op: "fetch"; url: string };

/** One operation on the target element (or, for `fetch`, on a data:/blob: URL the page owns). */
async function pageImageOp(target: PageTarget | null, o: PageOp) {
  const find = (): Element | null => {
    if (!target) return null;
    if (target.index != null) return document.querySelector(`[data-llm-image="${Number(target.index)}"]`);
    if (target.ref) return document.querySelector(`[data-llm-ref="${CSS.escape(target.ref)}"]`);
    if (target.selector) return document.querySelector(target.selector);
    return null;
  };
  const kindOf = (el: Element): { kind: ImageKind; src?: string; cors?: boolean } => {
    if (el instanceof HTMLImageElement) return { kind: "img", src: el.currentSrc || el.src, ...(el.crossOrigin !== null ? { cors: true } : {}) };
    if (el instanceof HTMLCanvasElement) return { kind: "canvas" };
    if (el instanceof HTMLVideoElement) return { kind: "video", src: el.currentSrc || el.src || undefined };
    if (el instanceof SVGSVGElement) return { kind: "svg" };
    const url = /url\(["']?(.*?)["']?\)/.exec(getComputedStyle(el).backgroundImage)?.[1];
    if (url) return { kind: "background", src: new URL(url, document.baseURI).href };
    // A wrapper around one image (picture, figure, a link): use the image inside.
    const inner = el.querySelector("img, canvas, video, svg");
    return inner ? kindOf(inner) : { kind: "element" };
  };
  const inner = (el: Element) => (el instanceof HTMLImageElement || el instanceof HTMLCanvasElement || el instanceof HTMLVideoElement || el instanceof SVGSVGElement || /url\(/.test(getComputedStyle(el).backgroundImage) ? el : (el.querySelector("img, canvas, video, svg") ?? el));

  if (o.op === "fetch") {
    try {
      const blob = await (await fetch(o.url)).blob();
      const data = await new Promise<string>((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result));
        r.onerror = () => reject(r.error);
        r.readAsDataURL(blob);
      });
      return { ok: true as const, type: blob.type, data };
    } catch (e) {
      return { ok: false as const, error: `Could not read ${o.url.slice(0, 40)} in the page: ${(e as Error)?.message ?? e}` };
    }
  }

  const found = target ? find() : null;
  if (target && !found) return { ok: false as const, error: target.index != null ? `No image ${target.index}: call list_page_images again (the page may have changed)` : "No element matched the target" };
  const viewport = { width: innerWidth, height: innerHeight };

  if (o.op === "resolve") return { ok: true as const, origin: location.origin, ...(found ? kindOf(found) : { kind: "viewport" as const }) };

  if (o.op === "reveal") {
    if (found) {
      found.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    }
    const r = found ? inner(found).getBoundingClientRect() : { x: 0, y: 0, width: viewport.width, height: viewport.height };
    return { ok: true as const, rect: { x: r.x, y: r.y, width: r.width, height: r.height }, viewport };
  }

  // dom: draw it on a canvas here and read the pixels back.
  const el = inner(found!);
  let source: CanvasImageSource;
  let w = 0;
  let h = 0;
  if (el instanceof HTMLImageElement) {
    if (!el.complete || !el.naturalWidth) await el.decode().catch(() => {});
    [source, w, h] = [el, el.naturalWidth, el.naturalHeight];
    if (!w) return { ok: false as const, error: "The image hasn't loaded (or failed to load)" };
  } else if (el instanceof HTMLCanvasElement) {
    [source, w, h] = [el, el.width, el.height];
  } else if (el instanceof HTMLVideoElement) {
    if (el.readyState < 2) return { ok: false as const, error: "The video has no frame to read yet" };
    [source, w, h] = [el, el.videoWidth, el.videoHeight];
  } else {
    const k = kindOf(el).kind;
    return { ok: false as const, error: `dom can't read a${k === "element" ? "n element without an image" : ` ${k}`}${k === "background" ? "; use fetch" : ""}` };
  }
  const scale = Math.min(1, o.maxSize / Math.max(w, h, 1));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  try {
    canvas.getContext("2d")!.drawImage(source, 0, 0, canvas.width, canvas.height);
    return { ok: true as const, data: canvas.toDataURL("image/png"), width: w, height: h };
  } catch (e) {
    const name = (e as Error)?.name;
    return {
      ok: false as const,
      error: name === "SecurityError"
        ? "SecurityError: the canvas is tainted (a cross-origin image served without CORS), so the page may not read its pixels"
        : `Could not draw it: ${(e as Error)?.message ?? e}`,
    };
  }
}

// ---- In the extension page ----------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function inTab<T>(tabId: number, func: (...a: any[]) => unknown, args: unknown[], world: "ISOLATED" | "MAIN" = "ISOLATED"): Promise<T> {
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, world, func, args });
  return res?.result as T;
}

interface Encoded {
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  data: string;
  width: number;
  height: number;
}

async function blobOf(dataUrl: string): Promise<Blob> {
  return (await fetch(dataUrl)).blob();
}

/**
 * Re-encode to at most maxSize px a side and a size the model accepts. `format` auto: PNG when the
 * source is PNG/GIF (or a capture) and it stays small, else JPEG.
 */
async function encode(src: Blob | ImageBitmap, maxSize: number, format: string | undefined, crop?: Rect): Promise<Encoded> {
  const bitmap = src instanceof Blob ? await createImageBitmap(src) : src;
  try {
    const area = crop ?? { x: 0, y: 0, width: bitmap.width, height: bitmap.height };
    const preferPng = format === "png" || (format !== "jpeg" && format !== "webp" && (!(src instanceof Blob) || /png|gif/.test(src.type)));
    let max = maxSize;
    for (let attempt = 0; attempt < 6; attempt++) {
      const size = scaleTo(area.width, area.height, max);
      const canvas = new OffscreenCanvas(size.width, size.height);
      const ctx = canvas.getContext("2d")!;
      const type = preferPng && attempt === 0 ? "image/png" : format === "webp" ? "image/webp" : "image/jpeg";
      if (type === "image/jpeg") {
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, size.width, size.height);
      }
      ctx.drawImage(bitmap, area.x, area.y, area.width, area.height, 0, 0, size.width, size.height);
      const out = await canvas.convertToBlob({ type, quality: 0.85 });
      const data = toBase64(new Uint8Array(await out.arrayBuffer()));
      const budget = type === "image/png" && format !== "png" ? PNG_BUDGET : MAX_IMAGE_BASE64;
      if (data.length <= budget) return { mimeType: type, data, width: size.width, height: size.height };
      if (type !== "image/png") max = Math.floor(Math.max(size.width, size.height) * 0.7);
    }
    throw new Error("The image is too large to send even when scaled down");
  } finally {
    if (src instanceof Blob) bitmap.close();
  }
}

let lastCapture = 0;

/** Capture the visible part of `tabId`, made active in its window for the moment it takes. */
async function capture(tabId: number, target: PageTarget | null): Promise<{ bitmap: ImageBitmap; crop: Rect }> {
  const tab = await chrome.tabs.get(tabId);
  const [prev] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
  const switched = prev?.id !== tabId;
  if (switched) {
    await chrome.tabs.update(tabId, { active: true });
    await new Promise((r) => setTimeout(r, 250));
  }
  try {
    const shown = await inTab<{ ok: boolean; error?: string; rect?: Rect; viewport?: { width: number; height: number } }>(tabId, pageImageOp, [target, { op: "reveal" }]);
    if (!shown?.ok) throw new Error(shown?.error ?? "Could not find it in the page");
    const wait = lastCapture + CAPTURE_GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastCapture = Date.now();
    if (!(await chrome.permissions.contains({ origins: ["<all_urls>"] }))) {
      throw new Error("screenshot needs page access on all sites (the optional <all_urls> permission): allow it in the Tools panel");
    }
    const url = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
    const bitmap = await createImageBitmap(await blobOf(url));
    // Capture px per CSS px: devicePixelRatio and page zoom together.
    const crop = cropRect(shown.rect!, bitmap.width / shown.viewport!.width, bitmap);
    if (!crop) {
      bitmap.close();
      throw new Error("The element is not on screen (it may be hidden or covered by a fixed layer)");
    }
    return { bitmap, crop };
  } finally {
    if (switched && prev?.id != null) await chrome.tabs.update(prev.id, { active: true }).catch(() => {});
  }
}

interface Attempt {
  method: ImageMethod;
  error: string;
}

const HINTS: Record<ImageMethod, string> = {
  dom: "try fetch (re-downloads the URL) or screenshot (captures the screen)",
  fetch: "try screenshot (captures what is shown, so login-only and hotlink-protected images work) or dom",
  screenshot: "try dom or fetch, or scroll the element into view and make sure nothing covers it",
};

/** list_page_images: the page's images, numbered for get_page_image, with the method likely to work. */
export async function list_page_images(args: Args) {
  const tabId = await resolveTabId(args);
  await assertRunnable(tabId);
  const limit = Math.min(num(args.limit, 50), 200);
  const raw = await inTab<ReturnType<typeof pageListImages>>(tabId, pageListImages, [limit, args.visibleOnly === true, 5000]);
  return {
    url: raw.url,
    viewport: raw.viewport,
    total: raw.total,
    ...(raw.total > raw.images.length ? { shown: raw.images.length } : {}),
    images: raw.images.map((i) => ({
      ...i,
      src: shownSrc(i.src),
      sameOrigin: isSameOrigin(i.src, raw.origin),
      suggested: suggestMethod({ kind: i.kind, src: i.src, cors: i.cors }, raw.origin),
    })),
  };
}

/** get_page_image: one image as a data: URL, by the method asked for or the first that works. */
export async function get_page_image(args: Args) {
  const tabId = await resolveTabId(args);
  await assertRunnable(tabId);
  const maxSize = Math.min(num(args.maxSize, DEFAULT_MAX_SIZE), MAX_MAX_SIZE);
  const format = typeof args.format === "string" ? args.format : undefined;
  const method = typeof args.method === "string" ? args.method : "auto";
  if (!["auto", "dom", "fetch", "screenshot"].includes(method)) throw new Error(`Unknown method "${method}": use auto, dom, fetch or screenshot`);

  const target: PageTarget | null =
    args.index != null ? { index: Number(args.index) }
    : typeof args.ref === "string" && args.ref ? { ref: args.ref.replace(/^f\d+/, "") }
    : typeof args.selector === "string" && args.selector ? { selector: args.selector }
    : null;
  const url = typeof args.url === "string" && args.url ? args.url : undefined;
  if (!target && !url && method !== "screenshot" && method !== "auto") {
    throw new Error("Give index (from list_page_images), ref (from browser_snapshot), selector or url — or method screenshot for the whole visible page");
  }

  let info: ImageInfo;
  let origin = "";
  if (target) {
    const r = await inTab<{ ok: boolean; error?: string; origin?: string; kind?: ImageInfo["kind"]; src?: string; cors?: boolean }>(tabId, pageImageOp, [target, { op: "resolve" }]);
    if (!r?.ok) return { ok: false, error: r?.error ?? "Could not find it in the page" };
    info = { kind: r.kind!, ...(r.src ? { src: r.src } : {}), ...(r.cors ? { cors: true } : {}) };
    origin = r.origin!;
  } else if (url) {
    info = { kind: "url", src: url };
  } else {
    info = { kind: "viewport" };
  }

  const order = autoOrder(info, origin);
  const methods: ImageMethod[] = method === "auto" ? order : [method as ImageMethod];
  const tried: Attempt[] = [];
  for (const m of methods) {
    try {
      const got = await getBy(m, tabId, target, info, maxSize, format);
      return {
        ok: true,
        method: m,
        kind: info.kind,
        ...(info.src ? { src: shownSrc(info.src) } : {}),
        width: got.width,
        height: got.height,
        mimeType: got.mimeType,
        ...(tried.length ? { tried } : {}),
        ...(m === "screenshot" ? { note: "Captured from the screen: anything drawn over the element is included." } : {}),
        image: `data:${got.mimeType};base64,${got.data}`,
      };
    } catch (e) {
      tried.push({ method: m, error: (e as Error)?.message ?? String(e) });
    }
  }
  const last = tried.at(-1)?.method;
  return {
    ok: false,
    kind: info.kind,
    ...(info.src ? { src: shownSrc(info.src) } : {}),
    tried,
    ...(method !== "auto" && last ? { hint: HINTS[last] } : {}),
  };
}

async function getBy(m: ImageMethod, tabId: number, target: PageTarget | null, info: ImageInfo, maxSize: number, format: string | undefined): Promise<Encoded> {
  if (m === "dom") {
    if (!target) throw new Error("dom needs an element: give index, ref or selector");
    const r = await inTab<{ ok: boolean; error?: string; data?: string }>(tabId, pageImageOp, [target, { op: "dom", maxSize }]);
    if (!r?.ok) throw new Error(r?.error ?? "dom failed");
    return encode(await blobOf(r.data!), maxSize, format);
  }
  if (m === "fetch") {
    const src = info.src;
    if (!fetchable(src)) throw new Error(`fetch needs a URL, and this ${info.kind} has none`);
    if (/^(data|blob):/i.test(src!)) {
      const r = await inTab<{ ok: boolean; error?: string; type?: string; data?: string }>(tabId, pageImageOp, [null, { op: "fetch", url: src }], "MAIN");
      if (!r?.ok) throw new Error(r?.error ?? "fetch failed");
      if (/svg/.test(r.type ?? "")) throw new Error("It is an SVG, which this extension doesn't load as an image; use screenshot");
      return encode(await blobOf(r.data!), maxSize, format);
    }
    const allowed = await chrome.permissions.contains({ origins: ["<all_urls>"] });
    let got: { type: string; bytes: Uint8Array };
    try {
      got = await fetchRemoteImage(src!);
    } catch (e) {
      const msg = (e as Error)?.message ?? String(e);
      throw new Error(/Not a supported image type \(image\/svg/.test(msg) ? "It is an SVG, which this extension doesn't load as an image; use screenshot"
        : allowed ? `${msg} (sent without cookies: a login-only or hotlink-protected image needs screenshot)` : `${msg} (page access is off, so CORS applies: allow it in the Tools panel)`);
    }
    return encode(new Blob([got.bytes as BlobPart], { type: got.type }), maxSize, format);
  }
  const { bitmap, crop } = await capture(tabId, target);
  try {
    return await encode(bitmap, maxSize, format, crop);
  } finally {
    bitmap.close();
  }
}
