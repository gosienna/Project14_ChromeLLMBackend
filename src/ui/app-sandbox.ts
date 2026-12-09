// Sandbox page for workflow apps (manifest "sandbox"): the canvas posts { type: "render", html },
// and the composed document is shown in an inner srcdoc frame (same opaque origin, same sandbox
// CSP). The app's workflowApi messages (and an app step's done / fail / resize) go up to the canvas,
// and replies (and the end of a step run) come back down. Workflow tests drive the app through the
// same relay: test commands go down, their results and the app's console warnings come up.

const inner = document.getElementById("app") as HTMLIFrameElement;
/** What the app may send up: workflowApi calls, load/error reports, and app-step results. */
const UP = new Set(["app-api", "app-error", "app-console", "app-loaded", "step-done", "step-fail", "step-resize", "test-result"]);
const DOWN = new Set(["app-api-result", "step-run", "test-cmd"]);

window.addEventListener("message", (ev: MessageEvent) => {
  const m = ev.data as { type?: string; html?: string } | null;
  if (!m || typeof m.type !== "string") return;
  if (ev.source === parent) {
    if (m.type === "render" && typeof m.html === "string") inner.srcdoc = m.html;
    else if (DOWN.has(m.type)) inner.contentWindow?.postMessage(m, "*");
  } else if (ev.source === inner.contentWindow) {
    if (UP.has(m.type)) parent.postMessage(m, "*");
  }
});

parent.postMessage({ type: "app-sandbox-ready" }, "*");
