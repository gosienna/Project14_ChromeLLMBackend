// The public workflow gallery's handoff (docs/index.html on GitHub Pages): what the worker
// accepts from it. Pure.
//
// Only a top-level page under the gallery's origin and path may send, and only two messages:
// `ping` (is the extension installed? → its version) and `open-workflow` with the address of a
// workflow file under that same origin and path. The extension then opens My apps, which
// downloads the file itself and shows the install review; the page never sends code, and it
// can't make the extension fetch anything outside the gallery.

export interface GalleryConfig {
  /** e.g. "https://gosienna.github.io" */
  origin: string;
  /** e.g. "/Project14_ChromeLLMBackend/" (starts and ends with "/") */
  path: string;
}

export type GalleryMessage = { type: "ping" } | { type: "open-workflow"; url: string };

const MAX_URL = 2048;

/** A page or file address under the gallery's origin and path. */
export function underGallery(address: string | undefined, cfg: GalleryConfig): boolean {
  if (!address || address.length > MAX_URL) return false;
  let u: URL;
  try {
    u = new URL(address);
  } catch {
    return false;
  }
  return u.origin === cfg.origin && !u.username && !u.password && u.pathname.startsWith(cfg.path);
}

/** A message from the gallery page, strictly: unknown types or extra fields → null. */
export function parseGalleryMessage(raw: unknown, cfg: GalleryConfig): GalleryMessage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  const keys = Object.keys(m).sort().join(",");
  if (m.type === "ping" && keys === "type") return { type: "ping" };
  if (m.type === "open-workflow" && keys === "type,url" && typeof m.url === "string") {
    if (!underGallery(m.url, cfg)) return null;
    const u = new URL(m.url);
    if (!u.pathname.endsWith(".json")) return null;
    u.hash = "";
    return { type: "open-workflow", url: u.href };
  }
  return null;
}

/** The gallery config the build wrote (`__GALLERY__`, from gallery.config.json; a localhost one in test builds). */
declare const __GALLERY__: string;
export const galleryConfig = (): GalleryConfig => JSON.parse(__GALLERY__) as GalleryConfig;
