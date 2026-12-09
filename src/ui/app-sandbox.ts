// Sandbox page for workflow apps (manifest "sandbox"): the canvas posts { type: "render", html },
// and the composed document is shown in an inner srcdoc frame (same opaque origin, same sandbox
// CSP). The app's workflowApi messages (and an app step's done / fail / resize) go up to the canvas,
// and replies (and the end of a step run) come back down.

const inner = document.getElementById("app") as HTMLIFrameElement;
/** What the app may send up: workflowApi calls, load/error reports, and app-step results. */
const UP = new Set(["app-api", "app-error", "app-loaded", "step-done", "step-fail", "step-resize"]);

window.addEventListener("message", (ev: MessageEvent) => {
  const m = ev.data as { type?: string; html?: string } | null;
  if (!m || typeof m.type !== "string") return;
  if (ev.source === parent) {
    if (m.type === "render" && typeof m.html === "string") inner.srcdoc = m.html;
    else if (m.type === "app-api-result" || m.type === "step-run") inner.contentWindow?.postMessage(m, "*");
  } else if (ev.source === inner.contentWindow) {
    if (UP.has(m.type)) parent.postMessage(m, "*");
  }
});

parent.postMessage({ type: "app-sandbox-ready" }, "*");
