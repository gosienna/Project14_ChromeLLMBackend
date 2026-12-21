// Asked before an app or block with binary files leaves this browser (Export, upload to Drive): carry
// the files or not. They may be private: things the user uploaded, or files blocks saved while running.

import { h } from "../dom";
import { formatBytes } from "./file-bytes";
import type { FileMeta } from "./model";

/** Extensions up to 1.1.4 refuse a larger app file from Drive or a link. */
const OLD_LIMIT = 20_000_000;

/** true: include the files; false: leave them out (or there are none); null: cancelled. */
export function askIncludeFiles(name: string, files: FileMeta[], action: "Export" | "Upload"): Promise<boolean | null> {
  if (!files.length) return Promise.resolve(false);
  const bytes = files.reduce((n, f) => n + f.size, 0);
  return new Promise((resolve) => {
    const done = (v: boolean | null) => {
      overlay.remove();
      document.removeEventListener("keydown", onKey);
      resolve(v);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") done(null); };
    document.addEventListener("keydown", onKey);
    const include = h("input", { type: "checkbox", checked: true }) as HTMLInputElement;
    const go = h("button", { type: "button", class: "primary", onclick: () => done(include.checked) }, action);
    const overlay = h("div", { class: "wf-modal", role: "dialog", "aria-modal": "true", "aria-label": `${action} files` },
      h("div", { class: "card stack wf-modal-box wf-review" },
        h("strong", { class: "wf-review-title" }, `${action} "${name}"`),
        h("label", { class: "row" }, include, `Include files (${files.length}, ${formatBytes(bytes)})`),
        h("ul", { class: "wf-review-list wf-export-files" }, ...files.map((f) => h("li", {}, h("code", {}, f.name), h("span", { class: "muted" }, ` ${formatBytes(f.size)}`)))),
        h("p", { class: "small" }, "Anyone you share it with gets these files. They can include things you uploaded and files its blocks saved. Without them, the app may not work fully for others."),
        (bytes * 4) / 3 > OLD_LIMIT ? h("p", { class: "small warn-text" }, "With its files this is over 20 MB. People on version 1.1.4 or older of the extension can't load it from Drive or a link.") : null,
        h("div", { class: "row" }, go, h("button", { type: "button", onclick: () => done(null) }, "Cancel"))));
    document.body.append(overlay);
    go.focus();
  });
}
