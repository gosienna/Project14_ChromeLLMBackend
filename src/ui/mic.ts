// Asks for the microphone once in a tab: Chrome shows no permission prompt in the side panel,
// and a grant here covers the extension's pages there too. Nothing is recorded on this page.

import { h } from "./dom";

const app = document.getElementById("app")!;
const status = h("p", { class: "small muted", role: "status" });

async function allow() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const t of stream.getTracks()) t.stop();
    status.textContent = "Done. Go back to the chat and press Record again. This tab closes in a moment.";
    setTimeout(() => window.close(), 2500);
  } catch (e) {
    status.textContent = (e as DOMException).name === "NotAllowedError"
      ? "The microphone is blocked. Allow it with the icon at the right of the address bar, then try again."
      : `No microphone: ${(e as Error).message}`;
  }
}

app.append(
  h("h1", {}, "Allow the microphone"),
  h("p", {}, "The chat's Record button needs the microphone. Chrome can't ask from the side panel, so it asks here, once."),
  h("p", { class: "small muted" }, "Audio is only recorded while Record is on, and goes only to the backend you send it to."),
  h("button", { class: "primary", onclick: () => void allow() }, "Allow microphone"),
  status,
);
