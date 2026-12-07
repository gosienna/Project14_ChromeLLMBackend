// Playground: chat with the configured backends from inside the extension, with image input,
// the extension's own tools (registry in IndexedDB, tools/*) and raw views of every request and
// response (playground/raw.ts). Talks to the router over its own port; the router skips site
// consent here since this is extension UI, but keys still never reach this page.

import {
  IMAGE_MIME_TYPES,
  MAX_IMAGE_BASE64,
  MAX_IMAGES_PER_MESSAGE,
  type Availability,
  type ChatMessage,
  type ImageInput,
  type ImageMime,
  type SessionInfo,
  type ToolDecl,
} from "../shared/protocol";
import { Composer } from "./chat/composer";
import { ChatLog } from "./chat/log";
import { showAnswer as renderAnswer, streamReply, type ToolCallEvent } from "./chat/reply";
import type { ToolCard } from "./chat/tool-card";
import { showUsage } from "./chat/usage";
import { h, send as uiSend } from "./dom";
import { backendOptions, LlmClient, type Handlers, type Request } from "./llm-client";
import { modeTabs } from "./modes";
import { revokeImages } from "./remote-image";
import type { Payload } from "./playground/payload";
import { PendingRaw } from "./playground/raw";
import { ToolsPanel } from "./playground/tools-panel";
import { declarations, listTools, registryEvents, seedBuiltins } from "./tools/registry";
import { runToolWithValue } from "./tools/run";

const app = document.getElementById("app")!;

// ---- Port to the router -------------------------------------------------------

const client = new LlmClient();
client.onDisconnect = () => {
  session = null;
};
const request = <T,>(req: Request, handlers: Handlers = {}) => client.request<T>(req, handlers, backendId);
const send = (req: Request) => client.send(req, backendId);
const abort = (target: string) => client.abort(target);

// ---- State --------------------------------------------------------------------

interface Attachment extends ImageInput {
  url: string;
  name: string;
}

const BACKEND_KEY = "playground.backend";
const MARKDOWN_KEY = "playground.markdown";
let backendId = "local";
let session: SessionInfo | null = null;
let acceptsImages = false;
let attachments: Attachment[] = [];
/** True from submit until the reply finishes; `generating` is the prompt request once sent. */
let busy = false;
let generating: string | null = null;
/** Object URLs shown in the transcript; revoked when the chat is cleared. */
let urls: string[] = [];
/** The conversation's text turns, for the raw preview and for continuing in a new session. */
let transcript: ChatMessage[] = [];
/** The tool registry changed since the session was created. */
let toolsStale = false;

// ---- Elements -----------------------------------------------------------------

const backendSel = h("select", { "aria-label": "Backend", onchange: () => void switchBackend(backendSel.value) });
const status = h("span", { class: "small muted" });
const systemInput = h("textarea", { rows: 2, placeholder: "Optional system prompt", "aria-label": "System prompt", onchange: () => newChat() });
/** Render replies as Markdown and math (on by default; remembered in this browser). */
let renderMd = (() => {
  try {
    return localStorage.getItem(MARKDOWN_KEY) !== "off";
  } catch {
    return true;
  }
})();
const markdownToggle = h("input", { type: "checkbox", checked: renderMd, onchange: () => {
  renderMd = markdownToggle.checked;
  try {
    localStorage.setItem(MARKDOWN_KEY, renderMd ? "on" : "off");
  } catch {
    /* storage unavailable */
  }
  for (const el of chatLog.element.querySelectorAll<HTMLElement>("[data-md]")) showAnswer(el, el.dataset.md ?? "");
} });

const showAnswer = (el: HTMLElement, text: string) => renderAnswer(el, text, renderMd);

const tempInput = h("input", { type: "number", min: 0, max: 2, step: 0.1, placeholder: "default", "aria-label": "Temperature", onchange: () => newChat() });
const chatLog = new ChatLog("Send a message to start a conversation. Attach, paste or drop images to include them.");
const tray = h("div", { class: "pg-tray" });
const fileInput = h("input", { type: "file", accept: IMAGE_MIME_TYPES.join(","), multiple: true, hidden: true, onchange: () => {
  void addFiles([...(fileInput.files ?? [])]);
  fileInput.value = "";
} });
const attachBtn = h("button", { type: "button", onclick: () => fileInput.click() }, "Add image");
const usage = h("span", { class: "small muted" });
const toolsPanel = new ToolsPanel();
const toolsBox = h("details", { class: "pg-tools-box" }, h("summary", {}, "Tools"), toolsPanel.element);
const pendingRaw = new PendingRaw(pendingPayload, async () => new Set((await listTools()).map((t) => t.name)));
const note = h("span", { class: "small pg-note", role: "status" });
const composer = new Composer({
  placeholder: "Message",
  onSubmit: () => void submit(),
  above: [pendingRaw.panel, tray],
  left: [attachBtn, fileInput, pendingRaw.toggle, note],
  right: [usage],
});
const input = composer.input;

function flash(text: string) {
  note.textContent = text;
  setTimeout(() => note.textContent === text && (note.textContent = ""), 5000);
}

// ---- Backends -----------------------------------------------------------------

async function loadBackends() {
  const options = await backendOptions(client);
  let saved: string | null = null;
  try {
    saved = localStorage.getItem(BACKEND_KEY);
  } catch {
    /* storage unavailable */
  }
  backendId = options.some(([id]) => id === saved) ? saved! : options[0][0];
  backendSel.replaceChildren(...options.map(([id, label]) => h("option", { value: id, selected: id === backendId }, label)));
}

async function describeBackend() {
  status.textContent = "Checking backend…";
  try {
    const [info, avail] = await Promise.all([
      request<{ name: string; backend: string; images: boolean }>({ kind: "info" }).promise,
      request<Availability>({ kind: "availability" }).promise,
    ]);
    acceptsImages = info.images;
    const note = avail === "downloadable" ? " · downloads on first message" : avail === "downloading" ? " · downloading" : avail === "unavailable" ? " · unavailable on this device" : "";
    status.textContent = `${info.name} on ${info.backend}${note}`;
  } catch (e) {
    acceptsImages = false;
    status.textContent = (e as Error).message;
  }
  attachBtn.title = acceptsImages ? "" : "This backend reads text only. Pick a cloud provider or Chrome's built-in model for images.";
  renderTray();
}

async function switchBackend(id: string) {
  backendId = id;
  try {
    localStorage.setItem(BACKEND_KEY, id);
  } catch {
    /* storage unavailable */
  }
  newChat();
  await describeBackend();
}

// ---- Conversation -------------------------------------------------------------

function newChat() {
  if (generating) abort(generating);
  dropSession();
  for (const u of urls) URL.revokeObjectURL(u);
  urls = [];
  revokeImages();
  transcript = [];
  chatLog.clear();
  showUsage(usage, null, undefined);
  void pendingRaw.refresh();
}

function dropSession() {
  if (session) send({ kind: "destroy", sessionId: session.sessionId });
  session = null;
}

const systemPrompt = (): ChatMessage[] => (systemInput.value.trim() ? [{ role: "system", content: systemInput.value.trim() }] : []);

/** Declarations of the enabled tools, as a session is created with them. */
async function enabledTools(): Promise<ToolDecl[]> {
  return declarations(await listTools());
}

/** What the next Send passes to the backend (shown and editable in the composer's raw panel). */
async function pendingPayload(): Promise<Payload> {
  const tools = await enabledTools();
  return { messages: [...systemPrompt(), ...transcript, { role: "user", content: input.value }], ...(tools.length ? { tools } : {}) };
}

/**
 * The open session, or a new one carrying the system prompt, the conversation so far (when the
 * tools changed mid-chat) and the enabled tools. An edited request supplies its own history and tools.
 */
async function ensureSession(onProgress: (f: number) => void, edited?: Payload): Promise<SessionInfo> {
  if (session) return session;
  const history = edited ? edited.messages.slice(0, -1) : [...systemPrompt(), ...transcript];
  const tools = edited ? (edited.tools ?? []) : await enabledTools();
  const temperature = tempInput.value === "" ? undefined : Math.min(2, Math.max(0, Number(tempInput.value)));
  toolsStale = false;
  session = await request<SessionInfo>(
    {
      kind: "create",
      options: { ...(history.length ? { initialPrompts: history } : {}), ...(temperature === undefined ? {} : { temperature }), ...(tools.length ? { tools } : {}) },
      monitor: true,
    },
    { onProgress },
  ).promise;
  showUsage(usage, session, session.inputUsage);
  return session;
}

// ---- Tools --------------------------------------------------------------------

/** Tool results sent back to the model are capped (Project05's limits): local models have small contexts. */
const resultLimit = () => (backendId === "local" || backendId.startsWith("local:") ? 3000 : 8000);
const capResult = (text: string) => (text.length > resultLimit() ? `${text.slice(0, resultLimit())}\n...[truncated, ${text.length} chars total]` : text);

async function webSearch(args: Record<string, unknown>) {
  return uiSend({ type: "tool:web_search", args });
}

/** Run a tool the model called; the reply shows it in `card` and sends the result back. */
async function runTool(call: ToolCallEvent, card: ToolCard) {
  const out = await runToolWithValue(call.name, call.arguments, { confirm: (rec) => card.ask(rec), webSearch });
  return { text: capResult(out.text), isError: false, value: out.value };
}

// ---- Sending ------------------------------------------------------------------

async function submit() {
  if (busy) {
    if (generating) abort(generating);
    return;
  }
  const edited = pendingRaw.override;
  const text = edited ? edited.messages.at(-1)!.content : input.value.trim();
  const images = edited ? [] : attachments;
  if (!text && !images.length) return;
  input.value = "";
  if (!edited) {
    attachments = [];
    renderTray();
  }

  if (edited) {
    // The edited request replaces the conversation: a fresh session from its messages and tools.
    pendingRaw.clearOverride();
    if (generating) abort(generating);
    dropSession();
    chatLog.element.replaceChildren();
    const history = edited.messages.slice(0, -1);
    const system = history[0]?.role === "system" ? history.shift()! : null;
    systemInput.value = system?.content ?? "";
    transcript = history;
    chatLog.notice("Sent an edited request: the conversation below starts from it.");
    for (const m of history) {
      const el = h("div", { class: "pg-text" });
      if (m.role === "assistant") showAnswer(el, m.content);
      else el.textContent = m.content;
      chatLog.bubble(m.role as "user" | "assistant", el);
    }
  } else if (toolsStale && session) {
    // Tools are fixed per session; continue the conversation in one with the new tools.
    dropSession();
    chatLog.notice("Tools changed: continuing in a new session with the updated tools.");
  }

  urls.push(...images.map((i) => i.url));
  chatLog.bubble("user",
    ...(images.length ? [h("div", { class: "pg-images" }, ...images.map((i) => h("img", { src: i.url, alt: i.name })))] : []),
    ...(text ? [h("div", { class: "pg-text" }, text)] : []));

  setBusy(true);
  const result = await streamReply({
    client,
    backend: backendId,
    log: chatLog,
    session: (onProgress) => ensureSession(onProgress, edited ?? undefined),
    input: { role: "user", content: text, ...(images.length ? { images: images.map(({ mimeType, data }) => ({ mimeType, data })) } : {}) },
    runTool,
    markdown: () => renderMd,
    onStart: (id) => (generating = id),
    onUsage: (n) => showUsage(usage, session, n),
  });
  if (!result.error) {
    if (result.session) showUsage(usage, result.session, result.inputUsage);
    transcript.push({ role: "user", content: text }, { role: "assistant", content: result.answer });
  }
  generating = null;
  setBusy(false);
  void pendingRaw.refresh();
}

function setBusy(on: boolean) {
  busy = on;
  composer.setBusy(on);
  for (const el of [backendSel, systemInput, tempInput]) el.disabled = on;
}

// ---- Images -------------------------------------------------------------------

/** Long edge cap; larger images are downscaled before upload (providers resize them anyway). */
const MAX_EDGE = 1568;

const isMime = (t: string): t is ImageMime => (IMAGE_MIME_TYPES as readonly string[]).includes(t);

function toBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).slice(String(r.result).indexOf(",") + 1));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

async function readImage(file: File): Promise<Attachment> {
  let blob: Blob = file;
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error(`${file.name} is not an image this browser can read`);
  });
  const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
  if (scale < 1 || !isMime(file.type)) {
    const canvas = new OffscreenCanvas(Math.round(bitmap.width * scale), Math.round(bitmap.height * scale));
    canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    blob = await canvas.convertToBlob({ type: file.type === "image/png" ? "image/png" : "image/jpeg", quality: 0.9 });
    if (blob.size * 1.37 > MAX_IMAGE_BASE64) blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
  }
  bitmap.close();
  const data = await toBase64(blob);
  if (data.length > MAX_IMAGE_BASE64) throw new Error(`${file.name} is too large (max ~5 MB)`);
  return { mimeType: blob.type as ImageMime, data, url: URL.createObjectURL(blob), name: file.name };
}

async function addFiles(files: File[]) {
  const images = files.filter((f) => f.type.startsWith("image/"));
  if (!images.length) return;
  const room = MAX_IMAGES_PER_MESSAGE - attachments.length;
  for (const f of images.slice(0, room)) {
    try {
      attachments.push(await readImage(f));
    } catch (e) {
      flash((e as Error).message);
    }
  }
  if (images.length > room) flash(`Up to ${MAX_IMAGES_PER_MESSAGE} images per message`);
  renderTray();
}

function renderTray() {
  tray.replaceChildren(...attachments.map((a, i) => h("figure", { class: "pg-thumb" },
    h("img", { src: a.url, alt: a.name }),
    h("button", { type: "button", class: "pg-remove", "aria-label": `Remove ${a.name}`, onclick: () => {
      URL.revokeObjectURL(a.url);
      attachments.splice(i, 1);
      renderTray();
    } }, "×"))));
  tray.hidden = !attachments.length;
  const warn = attachments.length > 0 && !acceptsImages;
  tray.classList.toggle("pg-tray-warn", warn);
  if (warn) tray.append(h("p", { class: "small warn" }, "This backend reads text only; sending images will fail."));
}

// ---- Page ---------------------------------------------------------------------

async function main() {
  // Listen first: the Tools panel rendered before the built-ins were seeded.
  registryEvents.addEventListener("change", () => {
    toolsStale = true;
    void toolsPanel.render();
    void pendingRaw.refresh();
  });
  await Promise.all([loadBackends(), seedBuiltins()]);
  let previewTimer: ReturnType<typeof setTimeout> | undefined;
  input.addEventListener("input", () => {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => void pendingRaw.refresh(), 250);
  });
  input.addEventListener("paste", (e) => {
    const files = [...(e.clipboardData?.files ?? [])];
    if (files.some((f) => f.type.startsWith("image/"))) {
      e.preventDefault();
      void addFiles(files);
    }
  });
  document.addEventListener("dragover", (e) => {
    if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
  });
  document.addEventListener("drop", (e) => {
    e.preventDefault();
    void addFiles([...(e.dataTransfer?.files ?? [])]);
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !("settings" in changes) || busy) return;
    const before = backendSel.selectedOptions[0]?.textContent;
    void loadBackends().then(() => {
      // A different backend or model invalidates the open session.
      if (backendSel.selectedOptions[0]?.textContent !== before) newChat();
      return describeBackend();
    });
  });

  app.append(
    h("header", { class: "pg-head" },
      h("div", { class: "row" },
        modeTabs("playground"),
        h("span", { class: "pg-spacer" }),
        h("a", { href: "options.html", class: "small" }, "Settings")),
      h("h1", {}, "Playground"),
      h("div", { class: "row" }, backendSel, status, h("span", { class: "pg-spacer" }), h("button", { type: "button", onclick: () => newChat() }, "New chat")),
      h("details", {},
        h("summary", { class: "small muted" }, "Session options"),
        h("div", { class: "stack", style: "margin-top:8px" },
          systemInput,
          h("label", { class: "small" }, "Temperature ", tempInput),
          h("label", { class: "small" }, markdownToggle, " Render Markdown and math in replies"),
          h("p", { class: "small muted" }, "Changing these starts a new chat. Conversations here are not tied to any website and are not saved."))),
      toolsBox),
    chatLog.element,
    composer.element,
  );
  renderTray();
  await describeBackend();
  input.focus();
}

main().catch((e) => app.append(h("p", { class: "warn" }, String(e))));
