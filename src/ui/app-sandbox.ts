// Sandbox page for workflow apps (manifest "sandbox"): the canvas posts { type: "render", html },
// and the composed document is shown in an inner srcdoc frame (same opaque origin, same sandbox
// CSP). The app's workflowApi messages go up to the canvas, and replies come back down.

const inner = document.getElementById("app") as HTMLIFrameElement;

window.addEventListener("message", (ev: MessageEvent) => {
  const m = ev.data as { type?: string; html?: string } | null;
  if (!m || typeof m.type !== "string") return;
  if (ev.source === parent) {
    if (m.type === "render" && typeof m.html === "string") inner.srcdoc = m.html;
    else if (m.type === "app-api-result") inner.contentWindow?.postMessage(m, "*");
  } else if (ev.source === inner.contentWindow) {
    if (m.type === "app-api" || m.type === "app-error" || m.type === "app-loaded") parent.postMessage(m, "*");
  }
});

parent.postMessage({ type: "app-sandbox-ready" }, "*");
