// A tool call in a reply: its arguments (streaming in while the model writes them), a prompt when
// the tool asks before running, then the result, with thumbnails when the result lists images.

import { h } from "../dom";
import { hydrateImages } from "../remote-image";
import type { ToolRecord } from "../tools/registry";
import type { ImageInput } from "../../shared/protocol";
import { imageDataUrl } from "../tools/tool-images";

/** Thumbnails of images sent to the model with a result. data: URLs load under COEP. */
function attachedImages(images: ImageInput[] | undefined): HTMLElement | null {
  if (!images?.length) return null;
  return h("div", { class: "pg-tool-images", title: "Sent to the model with this result" },
    ...images.map((img) => h("img", { class: "pg-tool-img", src: imageDataUrl(img), alt: "Image from the tool" })));
}

export interface ToolCard {
  el: HTMLDetailsElement;
  /** More argument text from a call the model is still writing, and its name once known. */
  append(text: string, name?: string): void;
  /** The call is complete: show its name and parsed arguments. */
  start(name: string, args: Record<string, unknown>): void;
  ask(rec: ToolRecord): Promise<boolean>;
  /** `images`: what the tool returned for the model to see (get_page_image), shown as thumbnails. */
  done(text: string, isError: boolean, value?: unknown, images?: ImageInput[]): void;
}

/** Thumbnails for a result with an images list (web_search with include_images); null otherwise. */
function imageGrid(value: unknown): HTMLElement | null {
  const images = (value as { images?: unknown } | null)?.images;
  if (!Array.isArray(images)) return null;
  const tiles = images.flatMap((img: { url?: unknown; sourceUrl?: unknown; description?: unknown }) => {
    if (typeof img?.url !== "string" || !/^https?:/i.test(img.url)) return [];
    const href = typeof img.sourceUrl === "string" && /^https?:/i.test(img.sourceUrl) ? img.sourceUrl : img.url;
    const alt = typeof img.description === "string" ? img.description : "";
    return [h("a", { href, target: "_blank", rel: "noopener noreferrer", title: alt || img.url }, h("img", { class: "pg-tool-img", "data-src": img.url, alt }))];
  });
  if (!tiles.length) return null;
  const grid = h("div", { class: "pg-tool-images" }, ...tiles);
  hydrateImages(grid);
  return grid;
}

/** A card for a call; with no arguments yet it is a draft that fills in through append(). */
export function toolCard(name: string, args?: Record<string, unknown>): ToolCard {
  const label = h("code", {}, name || "…");
  const status = h("span", { class: "small muted" }, args ? "running…" : "writing…");
  const argsEl = h("pre", { class: "pg-tool-args" }, args ? JSON.stringify(args, null, 2) : "");
  const result = h("pre", { class: "pg-tool-result", hidden: true });
  const actions = h("div", { class: "row", hidden: true });
  const el = h("details", { class: `pg-toolcall${args ? "" : " pg-draft"}`, open: true },
    h("summary", { class: "small" }, "Tool ", label, " ", status),
    argsEl,
    actions,
    result);
  return {
    el,
    append(text, n) {
      if (n && label.textContent !== n) label.textContent = n;
      argsEl.textContent += text;
      argsEl.scrollTop = argsEl.scrollHeight;
    },
    start(n, a) {
      label.textContent = n;
      argsEl.textContent = JSON.stringify(a, null, 2);
      status.textContent = "running…";
      el.classList.remove("pg-draft");
    },
    ask(rec) {
      status.textContent = "waiting for you";
      el.open = true;
      return new Promise((resolve) => {
        const answer = (ok: boolean) => {
          actions.hidden = true;
          status.textContent = ok ? "running…" : "declined";
          resolve(ok);
        };
        actions.replaceChildren(
          h("span", { class: "small" }, `Run ${rec.name}?`),
          h("button", { type: "button", class: "primary", onclick: () => answer(true) }, "Run"),
          h("button", { type: "button", onclick: () => answer(false) }, "Deny"));
        actions.hidden = false;
      });
    },
    done(text, isError, value, images) {
      status.textContent = isError ? "failed" : "done";
      result.textContent = text;
      result.hidden = false;
      result.classList.toggle("warn-text", isError);
      const grid = isError ? null : (attachedImages(images) ?? imageGrid(value));
      if (grid) result.before(grid);
      // Stay open when there are pictures to look at.
      el.open = !!grid;
    },
  };
}
