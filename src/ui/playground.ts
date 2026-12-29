// Playground (the side panel's Chat): chat with any backend from inside the extension. Every
// provider is listed; one that isn't set up gets its setup (Turn on, an API key field) under the
// picker, and Send waits for it. Image input,
// the extension's own tools (registry in IndexedDB, tools/*) and raw views of every request and
// response (playground/raw.ts). Talks to the router over its own port; the router skips site
// consent here since this is extension UI, but keys still never reach this page.

import { type Availability, type ChatMessage, type Modality, type SessionInfo, type ToolDecl } from "../shared/protocol";
import { Attachments, attachmentStrip, attachmentUrls } from "./chat/attachments";
import { AgentChat } from "./agent/agent-chat";
import { CHAT_GUIDE } from "./agent/prompt";
import { Composer } from "./chat/composer";
import { ChatLog } from "./chat/log";
import { showAnswer as renderAnswer, streamReply, type ToolCallEvent } from "./chat/reply";
import type { ToolCard } from "./chat/tool-card";
import { showUsage } from "./chat/usage";
import { h, send as uiSend } from "./dom";
import { AGENT_STATUS_KEY } from "../shared/agents";
import { backendOptions, LlmClient, type BackendOption, type Handlers, type Request } from "./llm-client";
import { isAgentId } from "../shared/agents";
import { backendStatus, statusText } from "../shared/backend-status";
import { setupControls } from "./backend-setup";
import { gatherFacts } from "./workflow/backend-check";
import { backendOptionNodes } from "./workflow/llm-roles";
import { modeTabs } from "./modes";
import "./embed";
import { revokeImages } from "./remote-image";
import type { Payload } from "./playground/payload";
import { PendingRaw } from "./playground/raw";
import { SkillsPanel } from "./playground/skills-panel";
import { ToolsPanel } from "./playground/tools-panel";
import { declarations, listTools, registryEvents, seedBuiltins } from "./tools/registry";
import { listSkills, onSkillsChange } from "../shared/skill-store";
import { skillIndex, skillScripts, type Skill } from "../shared/skills";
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

const BACKEND_KEY = "playground.backend";
const MARKDOWN_KEY = "playground.markdown";
let backendId = "local";
let session: SessionInfo | null = null;
/** True from submit until the reply finishes; `generating` is the prompt request once sent. */
let busy = false;
let generating: string | null = null;
/** Object URLs shown in the transcript; revoked when the chat is cleared. */
let urls: string[] = [];
/** The conversation's text turns, for the raw preview and for continuing in a new session. */
let transcript: ChatMessage[] = [];
/** The tool registry or the skills changed since the session was created. */
let toolsStale = false;
/** Skills switched on for the playground (kept current by onSkillsChange). */
let skills: Skill[] = [];

// ---- Elements -----------------------------------------------------------------

const backendSel = h("select", { "aria-label": "Backend", onchange: () => void switchBackend(backendSel.value) });
const status = h("span", { class: "small muted" });
/** The chosen backend's setup when it isn't ready: what is missing and the controls to fix it. */
const setupBar = h("div", { class: "pg-setup warn", hidden: true });
/** The options as last listed (every provider, switched off ones included). */
let backendList: BackendOption[] = [];
/** Why the chosen backend can't run yet, or null. */
let blocked: string | null = null;
// The Agent side keeps its chat: the agent gets the new prompt with the next message.
const systemInput = h("textarea", { rows: 2, placeholder: "Optional system prompt", "aria-label": "System prompt", onchange: () => { if (mode === "model") newChat(); } });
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
const attachments = new Attachments((message) => flash(message));
const usage = h("span", { class: "small muted" });
const toolsPanel = new ToolsPanel();
const toolsBox = h("details", { class: "pg-tools-box" }, h("summary", {}, "Tools"), toolsPanel.element);
const skillsPanel = new SkillsPanel();
const pendingRaw = new PendingRaw(pendingPayload, async () => new Set((await listTools()).map((t) => t.name)));
const note = h("span", { class: "small pg-note", role: "status" });
const modelComposer = new Composer({
  placeholder: "Message",
  onSubmit: () => void submit(),
  above: [pendingRaw.panel, attachments.tray],
  left: [usage, note],
  right: [h("button", { type: "button", onclick: () => newChat() }, "New chat")],
  more: [...attachments.controls, pendingRaw.toggle],
});
const input = modelComposer.input;

function flash(text: string) {
  note.textContent = text;
  setTimeout(() => note.textContent === text && (note.textContent = ""), 5000);
}

// ---- Backends -----------------------------------------------------------------

async function loadBackends() {
  const options = (backendList = await backendOptions(client, { all: true }));
  let saved: string | null = null;
  try {
    saved = localStorage.getItem(BACKEND_KEY);
  } catch {
    /* storage unavailable */
  }
  backendId = options.some(([id]) => id === saved) ? saved! : options[0][0];
  backendSel.replaceChildren(...backendOptionNodes(options, backendId));
}

/** An agent CLI reported its models: list them, also during a reply, without touching the chat. */
async function refreshAgentModels() {
  const options = await backendOptions(client, { all: true });
  if (!options.some(([id]) => id === backendId)) return;
  backendList = options;
  backendSel.replaceChildren(...backendOptionNodes(options, backendId));
}

/** Whether the chosen backend can run here; if not, its setup under the picker and Send blocked. */
async function checkSetup(): Promise<boolean> {
  const id = backendId;
  const facts = await gatherFacts(backendList);
  if (id !== backendId) return !blocked;
  const st = backendStatus(id, facts);
  if (st === "ok") {
    blocked = null;
    setupBar.hidden = true;
    setupBar.replaceChildren();
  } else {
    const label = backendSel.selectedOptions[0]?.textContent ?? id;
    blocked = `${label} isn't set up yet`;
    const note = h("span", { class: "small pg-note", role: "status" });
    setupBar.replaceChildren(
      h("p", { class: "small" }, h("strong", {}, label), `: ${statusText(id, st, facts)}. `, st === "no-key" ? "Paste your API key to chat with it. It stays in this browser and is used only for calls to that provider." : ""),
      h("div", { class: "row" }, ...setupControls(id, st, facts.settings, note, async () => {
        await loadBackends();
        await describeBackend();
      }), note));
    setupBar.hidden = false;
  }
  modelComposer.setBlocked(blocked);
  return !blocked;
}

async function describeBackend() {
  if (!(await checkSetup())) {
    status.textContent = "";
    attachments.setAccepts(["text"]);
    return;
  }
  status.textContent = "Checking backend…";
  try {
    const [info, avail] = await Promise.all([
      request<{ name: string; backend: string; images: boolean; inputs?: Modality[] }>({ kind: "info" }).promise,
      request<Availability>({ kind: "availability" }).promise,
    ]);
    attachments.setAccepts(info.inputs ?? (info.images ? ["text", "image"] : ["text"]));
    const note = avail === "downloadable" ? " · downloads on first message" : avail === "downloading" ? " · downloading" : avail === "unavailable" ? " · unavailable on this device" : "";
    // ACP has no sampling settings.
    status.textContent = `${info.name} on ${info.backend}${note}${isAgentId(backendId) ? " · temperature is ignored" : ""}`;
  } catch (e) {
    attachments.setAccepts(["text"]);
    status.textContent = (e as Error).message;
  }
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

/** The user's system prompt, then the list of skills that are on. */
const systemPrompt = (): ChatMessage[] => {
  const text = [systemInput.value.trim(), skillIndex(skills)].filter(Boolean).join("\n\n");
  return text ? [{ role: "system", content: text }] : [];
};

async function loadSkills() {
  skills = (await listSkills().catch(() => [] as Skill[])).filter((s) => s.playground);
}

/** Declarations of the enabled tools, as a session is created with them. */
async function enabledTools(): Promise<ToolDecl[]> {
  return declarations(await listTools(), { skills: { any: skills.length > 0, scripts: skills.some((s) => skillScripts(s).length > 0) } });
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
  const out = await runToolWithValue(call.name, call.arguments, { confirm: (rec) => card.ask(rec), webSearch, skills: async () => skills });
  return { text: capResult(out.text), isError: false, value: out.value };
}

// ---- Sending ------------------------------------------------------------------

async function submit() {
  if (busy) {
    if (generating) abort(generating);
    return;
  }
  if (blocked) return flash(`${blocked}: set it up above, or pick another backend.`);
  const edited = pendingRaw.override;
  const text = edited ? edited.messages.at(-1)!.content : input.value.trim();
  if (!text && !(edited ? 0 : attachments.count)) return;
  const { items, input: message } = edited ? { items: [], input: { role: "user" as const, content: text } } : attachments.take(text);
  input.value = "";

  if (edited) {
    // The edited request replaces the conversation: a fresh session from its messages and tools.
    pendingRaw.clearOverride();
    if (generating) abort(generating);
    dropSession();
    chatLog.element.replaceChildren();
    const history = edited.messages.slice(0, -1);
    const system = history[0]?.role === "system" ? history.shift()! : null;
    // The skill list is added back from the Skills panel; keep only the user's own prompt.
    const index = skillIndex(skills);
    const own = system?.content ?? "";
    systemInput.value = index && own.endsWith(index) ? own.slice(0, -index.length).trimEnd() : own;
    transcript = history;
    chatLog.notice("Sent an edited request: the conversation below starts from it.");
    for (const m of history) {
      const el = h("div", { class: "pg-text" });
      if (m.role === "assistant") showAnswer(el, m.content);
      else el.textContent = m.content;
      chatLog.bubble(m.role as "user" | "assistant", el);
    }
  } else if (toolsStale && session) {
    // Tools and the system prompt are fixed per session; continue the conversation in a new one.
    dropSession();
    chatLog.notice("Tools or skills changed: continuing in a new session with the updated ones.");
  }

  urls.push(...attachmentUrls(items));
  chatLog.bubble("user",
    ...(items.length ? [attachmentStrip(items)] : []),
    ...(text ? [h("div", { class: "pg-text" }, text)] : []));

  setBusy(true);
  const result = await streamReply({
    client,
    backend: backendId,
    log: chatLog,
    session: (onProgress) => ensureSession(onProgress, edited ?? undefined),
    resetSession: () => (session = null),
    input: message,
    runTool,
    markdown: () => renderMd,
    onStart: (id) => (generating = id),
    onUsage: (n) => showUsage(usage, session, n),
  });
  if (!result.error) {
    if (result.session) showUsage(usage, result.session, result.inputUsage);
    // Later sessions get the words and inlined files; images, audio and native PDFs aren't carried over.
    transcript.push({ role: "user", content: message.content }, { role: "assistant", content: result.answer });
  }
  generating = null;
  setBusy(false);
  void pendingRaw.refresh();
}

function setBusy(on: boolean) {
  busy = on;
  modelComposer.setBusy(on);
  for (const el of [backendSel, systemInput, tempInput]) el.disabled = on;
}

// ---- Agent: a local agent's own chat, with the tools and skills switched on here ------------

const MODE_KEY = "playground.mode";
let mode: "model" | "agent" = "model";
let agentChat: AgentChat | null = null;
const MAX_AGENT_TOOLS = 128;

function makeAgentChat(): AgentChat {
  const chat = new AgentChat({
    key: "playground",
    placeholder: "Message the agent",
    empty: "Chat with an agent installed on this computer. It works on its own with the tools and skills switched on under Tools and skills; it can't reach your files or run programs.",
    tools: async () => (await enabledTools())
      .slice(0, MAX_AGENT_TOOLS)
      .map((t) => ({ name: t.name, description: t.description.slice(0, 8000), inputSchema: t.inputSchema as Record<string, unknown> })),
    guide: async () => ({ guide: CHAT_GUIDE, extra: [systemInput.value.trim() && `# The user's own instructions\n\n${systemInput.value.trim()}`, skillIndex(skills)].filter(Boolean).join("\n\n") }),
    runTool: async (name, args, card) => {
      const out = await runToolWithValue(name, args, { confirm: (rec) => card.ask(rec), webSearch, skills: async () => skills });
      return { text: out.text.length > 30_000 ? `${out.text.slice(0, 30_000)}\n...[truncated, ${out.text.length} chars total]` : out.text, isError: false, value: out.value };
    },
  });
  void chat.start();
  return chat;
}

const modelRow = h("div", { class: "row" }, backendSel, status);
const modelBox = h("div", { class: "pg-side" });
const agentBox = h("div", { class: "pg-side", hidden: true });
const agentHead = h("div", { class: "stack", hidden: true });
const modeButtons = (["model", "agent"] as const).map((m) =>
  h("button", { type: "button", class: "pg-raw-tab", "data-mode": m, onclick: () => setMode(m) }, m === "model" ? "Model" : "Agent"));
const advancedLabel = h("summary", { class: "small muted" }, "Advanced");
const tempLabel = h("label", { class: "small" }, "Temperature ", tempInput);
const setupSlot = h("div", {}, setupBar);

/** Each side keeps its own conversation. */
function setMode(next: typeof mode) {
  mode = next;
  try {
    localStorage.setItem(MODE_KEY, next);
  } catch {
    /* storage unavailable */
  }
  const agent = next === "agent";
  if (agent && !agentChat) {
    agentChat = makeAgentChat();
    agentHead.append(agentChat.head, agentChat.context);
    agentBox.append(agentChat.log.element, agentChat.composer.element);
  }
  modelRow.hidden = setupSlot.hidden = modelBox.hidden = tempLabel.hidden = agent;
  agentHead.hidden = agentBox.hidden = !agent;
  advancedLabel.textContent = agent ? "Tools and skills" : "Advanced";
  for (const b of modeButtons) {
    b.classList.toggle("active", b.dataset.mode === next);
    b.setAttribute("aria-pressed", String(b.dataset.mode === next));
  }
}

// ---- Page ---------------------------------------------------------------------

async function main() {
  // Listen first: the Tools panel rendered before the built-ins were seeded.
  registryEvents.addEventListener("change", () => {
    toolsStale = true;
    void toolsPanel.render();
    void pendingRaw.refresh();
  });
  onSkillsChange(() => {
    void loadSkills().then(() => {
      toolsStale = true;
      void skillsPanel.render();
      void pendingRaw.refresh();
    });
  });
  await Promise.all([loadBackends(), seedBuiltins(), loadSkills()]);
  let previewTimer: ReturnType<typeof setTimeout> | undefined;
  input.addEventListener("input", () => {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => void pendingRaw.refresh(), 250);
  });
  attachments.bind(input, document, () => mode === "model");
  // A key saved, a provider switched on, a permission granted: the setup bar follows.
  chrome.permissions.onAdded.addListener(() => void describeBackend());
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && AGENT_STATUS_KEY in changes) void refreshAgentModels();
    if (area !== "local" || busy) return;
    if (!("settings" in changes)) {
      if (blocked) void describeBackend();
      return;
    }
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
        h("a", { href: "options.html", class: "small panel-hide" }, "Settings")),
      h("h1", { class: "panel-hide" }, "Chat"),
      h("div", { class: "pg-raw-tabs", role: "group", "aria-label": "Chat with" }, ...modeButtons),
      modelRow,
      setupSlot,
      agentHead,
      h("details", { class: "pg-advanced" },
        advancedLabel,
        h("div", { class: "stack", style: "margin-top:8px" },
          systemInput,
          tempLabel,
          h("label", { class: "small" }, markdownToggle, " Render Markdown and math in replies"),
          h("p", { class: "small muted" }, "Changing these starts a new chat. Conversations here are not tied to any website and are not saved."),
          toolsBox,
          skillsPanel.box))),
    modelBox,
    agentBox,
  );
  modelBox.append(chatLog.element, modelComposer.element);
  setMode((() => {
    try {
      return localStorage.getItem(MODE_KEY) === "agent" ? "agent" : "model";
    } catch {
      return "model";
    }
  })());
  await describeBackend();
  if (mode === "model") input.focus();
}

main().catch((e) => app.append(h("p", { class: "warn" }, String(e))));
