// Sandbox page for workflow blocks (manifest "sandbox"): the canvas posts { type: "render", html },
// and the composed document is shown in an inner srcdoc frame (same opaque origin, same sandbox
// CSP). The block's api messages (and its done / fail / tile size) go up to the canvas, and replies,
// variable and dataset changes it watches, and Stop come back down. Workflow tests drive the block
// through the same relay: test commands go down, their results and the block's console warnings come up.

const inner = document.getElementById("app") as HTMLIFrameElement;
// A page block's frame on a web page: no background of its own, the block draws everything.
if (new URLSearchParams(location.search).has("transparent")) {
  for (const el of [document.documentElement, document.body, inner]) el.style.background = "transparent";
  inner.setAttribute("allowtransparency", "true");
}
/** What the block may send up: api calls, load/error reports, its end, its tile size, test results. */
const UP = new Set(["app-api", "app-error", "app-console", "app-loaded", "block-done", "block-fail", "api-ui", "test-result"]);
const DOWN = new Set(["app-api-result", "api-event", "block-stop", "test-cmd"]);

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
