// The private protocol between the extension's worker and the native helper (packages/agent-helper),
// over Chrome native messaging. Used by both sides; both validate strictly. It carries an agent id
// and a conversation, never a command, path, argument or environment variable.

import { AGENT_STATES, type AgentInfo, type AgentModel } from "./agents";
import type { ChatMessage, ImageInput } from "./protocol";

export const AGENT_HOST = "com.local_llm.agent_helper";
export const AGENT_PROTOCOL = 1;

/** Text per message. Chrome refuses 1 MB from a helper, and JSON may spend six bytes on a character. */
export const TEXT_PIECE = 40_000;

/** What a conversation may hold for an agent: tool turns are already text (tools/prompted.ts). */
export interface AgentMessage {
  role: "system" | "user" | "assistant";
  content: string;
  images?: ImageInput[];
}

export type ToHelper =
  | { type: "hello"; id: string }
  | { type: "agents"; id: string }
  | { type: "generate"; id: string; agent: string; model?: string; messages: AgentMessage[] }
  | { type: "abort"; id: string; target: string }
  // An agent's own chat (ui/agent/): it runs its own loop, and its only tools are the ones named here.
  // `id` names the chat from then on.
  | { type: "chat-open"; id: string; agent: string; model?: string; system: string; tools: AgentTool[] }
  /** `id` names this turn: its text, thought, done and error come back under it, and `abort` stops it. */
  | { type: "chat-prompt"; id: string; chat: string; text: string; images?: ImageInput[] }
  | { type: "chat-close"; id: string; chat: string }
  | { type: "tool-result"; id: string; chat: string; call: string; text: string; isError: boolean };

/** A tool of the extension's, offered to an agent through the helper's MCP server. */
export interface AgentTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** The MCP server's name, which agents put before our tools' names. */
export const TOOL_SERVER = "browser";

export type FromHelper =
  | { type: "hello"; id: string; protocol: number; version: string }
  | { type: "agents"; id: string; agents: AgentInfo[] }
  | { type: "text" | "thought" | "notice"; id: string; text: string }
  /** During `generate`, when the CLI has started: the models it offers now, the one it runs first. */
  | { type: "models"; id: string; models: AgentModel[] }
  | { type: "done"; id: string }
  /** The chat is ready: the models the agent offers, and the one it runs. */
  | { type: "chat-opened"; id: string; models: AgentModel[]; model?: string }
  /** The chat `id` is over: its agent ended. */
  | { type: "chat-ended"; id: string; message: string }
  /** The agent of chat `id` calls one of our tools: its arguments as JSON, in pieces. */
  | { type: "tool-call"; id: string; call: string; name: string; args: string; last: boolean }
  | { type: "error"; id: string; name: string; message: string };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const only = (o: Obj, ...keys: string[]) => Object.keys(o).every((k) => keys.includes(k));
const isId = (v: unknown): v is string => typeof v === "string" && /^[\w.-]{1,100}$/.test(v);
const isStr = (v: unknown, max = 10_000): v is string => typeof v === "string" && v.length <= max;

/** A model id is passed to the CLI as an argument: never one that reads as a flag. */
export const isModelId = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9][\w.:/@[\]-]{0,119}$/.test(v);

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];

function parseImage(v: unknown): ImageInput | null {
  if (!isObj(v) || !only(v, "mimeType", "data") || !IMAGE_TYPES.includes(v.mimeType as string)) return null;
  return typeof v.data === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(v.data) ? ({ mimeType: v.mimeType, data: v.data } as ImageInput) : null;
}

function parseMessage(v: unknown): AgentMessage | null {
  if (!isObj(v) || !only(v, "role", "content", "images") || typeof v.content !== "string") return null;
  if (v.role !== "system" && v.role !== "user" && v.role !== "assistant") return null;
  if (v.images === undefined) return { role: v.role, content: v.content };
  if (v.role !== "user" || !Array.isArray(v.images)) return null;
  const images = v.images.map(parseImage);
  return images.every((i) => i !== null) ? { role: v.role, content: v.content, images: images as ImageInput[] } : null;
}

const LIMITS = { tools: 128, description: 8_000, schema: 60_000, system: 400_000, text: 2_000_000, images: 20 };

function parseTool(v: unknown): AgentTool | null {
  if (!isObj(v) || !only(v, "name", "description", "inputSchema")) return null;
  if (typeof v.name !== "string" || !/^[\w-]{1,64}$/.test(v.name) || !isStr(v.description, LIMITS.description) || !isObj(v.inputSchema)) return null;
  return JSON.stringify(v.inputSchema).length <= LIMITS.schema ? { name: v.name, description: v.description, inputSchema: v.inputSchema } : null;
}

/** The helper's check of a message from the extension; null refuses it. */
export function parseToHelper(v: unknown): ToHelper | null {
  if (!isObj(v) || !isId(v.id)) return null;
  switch (v.type) {
    case "hello":
    case "agents":
      return only(v, "type", "id") ? { type: v.type, id: v.id } : null;
    case "abort":
      return only(v, "type", "id", "target") && isId(v.target) ? { type: "abort", id: v.id, target: v.target } : null;
    case "generate": {
      if (!only(v, "type", "id", "agent", "model", "messages") || !isId(v.agent) || !Array.isArray(v.messages)) return null;
      if (v.model !== undefined && !isModelId(v.model)) return null;
      const messages = v.messages.map(parseMessage);
      if (!messages.length || !messages.every((m) => m !== null)) return null;
      return { type: "generate", id: v.id, agent: v.agent, ...(v.model !== undefined ? { model: v.model } : {}), messages: messages as AgentMessage[] };
    }
    case "chat-open": {
      if (!only(v, "type", "id", "agent", "model", "system", "tools") || !isId(v.agent) || !isStr(v.system, LIMITS.system)) return null;
      if ((v.model !== undefined && !isModelId(v.model)) || !Array.isArray(v.tools) || v.tools.length > LIMITS.tools) return null;
      const tools = v.tools.map(parseTool);
      if (!tools.every((t) => t !== null) || new Set(tools.map((t) => t.name)).size !== tools.length) return null;
      return { type: "chat-open", id: v.id, agent: v.agent, ...(v.model !== undefined ? { model: v.model } : {}), system: v.system, tools };
    }
    case "chat-prompt": {
      if (!only(v, "type", "id", "chat", "text", "images") || !isId(v.chat) || !isStr(v.text, LIMITS.text)) return null;
      if (v.images === undefined) return { type: "chat-prompt", id: v.id, chat: v.chat, text: v.text };
      if (!Array.isArray(v.images) || v.images.length > LIMITS.images) return null;
      const images = v.images.map(parseImage);
      return images.every((i) => i !== null) ? { type: "chat-prompt", id: v.id, chat: v.chat, text: v.text, images } : null;
    }
    case "chat-close":
      return only(v, "type", "id", "chat") && isId(v.chat) ? { type: "chat-close", id: v.id, chat: v.chat } : null;
    case "tool-result":
      return only(v, "type", "id", "chat", "call", "text", "isError") && isId(v.chat) && isId(v.call) && isStr(v.text, LIMITS.text) && typeof v.isError === "boolean"
        ? { type: "tool-result", id: v.id, chat: v.chat, call: v.call, text: v.text, isError: v.isError } : null;
  }
  return null;
}

function parseModel(v: unknown): AgentModel | null {
  if (!isObj(v) || !only(v, "id", "name", "context") || !isModelId(v.id) || !isStr(v.name, 200)) return null;
  if (v.context !== undefined && !(Number.isInteger(v.context) && (v.context as number) > 0)) return null;
  return { id: v.id, name: v.name, ...(v.context !== undefined ? { context: v.context as number } : {}) };
}

function parseInfo(v: unknown): AgentInfo | null {
  if (!isObj(v) || !only(v, "id", "state", "version", "detail", "models") || !isId(v.id) || !Array.isArray(v.models)) return null;
  if (!(AGENT_STATES as readonly unknown[]).includes(v.state)) return null;
  if ((v.version !== undefined && !isStr(v.version, 100)) || (v.detail !== undefined && !isStr(v.detail, 1000))) return null;
  const models = v.models.map(parseModel);
  if (!models.every((m) => m !== null)) return null;
  return { id: v.id, state: v.state as AgentInfo["state"], ...(v.version !== undefined ? { version: v.version as string } : {}), ...(v.detail !== undefined ? { detail: v.detail as string } : {}), models: models as AgentModel[] };
}

/** The worker's check of a message from the helper; null drops it. */
export function parseFromHelper(v: unknown): FromHelper | null {
  if (!isObj(v) || !isId(v.id)) return null;
  switch (v.type) {
    case "hello":
      return only(v, "type", "id", "protocol", "version") && Number.isInteger(v.protocol) && isStr(v.version, 100) ? { type: "hello", id: v.id, protocol: v.protocol as number, version: v.version } : null;
    case "agents": {
      if (!only(v, "type", "id", "agents") || !Array.isArray(v.agents)) return null;
      const agents = v.agents.map(parseInfo);
      return agents.every((a) => a !== null) ? { type: "agents", id: v.id, agents: agents as AgentInfo[] } : null;
    }
    case "models": {
      if (!only(v, "type", "id", "models") || !Array.isArray(v.models)) return null;
      const models = v.models.map(parseModel);
      return models.length && models.every((m) => m !== null) ? { type: "models", id: v.id, models: models as AgentModel[] } : null;
    }
    case "text":
    case "thought":
    case "notice":
      return only(v, "type", "id", "text") && isStr(v.text, TEXT_PIECE) ? { type: v.type, id: v.id, text: v.text } : null;
    case "done":
      return only(v, "type", "id") ? { type: "done", id: v.id } : null;
    case "chat-opened": {
      if (!only(v, "type", "id", "models", "model") || !Array.isArray(v.models) || (v.model !== undefined && !isModelId(v.model))) return null;
      const models = v.models.map(parseModel);
      return models.every((m) => m !== null) ? { type: "chat-opened", id: v.id, models: models as AgentModel[], ...(v.model !== undefined ? { model: v.model as string } : {}) } : null;
    }
    case "chat-ended":
      return only(v, "type", "id", "message") && isStr(v.message) ? { type: "chat-ended", id: v.id, message: v.message } : null;
    case "tool-call":
      return only(v, "type", "id", "call", "name", "args", "last") && isId(v.call) && typeof v.name === "string" && /^[\w-]{1,64}$/.test(v.name) && isStr(v.args, TEXT_PIECE) && typeof v.last === "boolean"
        ? { type: "tool-call", id: v.id, call: v.call, name: v.name, args: v.args, last: v.last } : null;
    case "error":
      return only(v, "type", "id", "name", "message") && isStr(v.name, 100) && isStr(v.message) ? { type: "error", id: v.id, name: v.name, message: v.message } : null;
  }
  return null;
}

/** `text` in pieces small enough for one native message, never splitting a surrogate pair. */
export function pieces(text: string, size = TEXT_PIECE): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; ) {
    let end = Math.min(text.length, i + size);
    const c = text.charCodeAt(end - 1);
    if (end < text.length && end - i > 1 && c >= 0xd800 && c <= 0xdbff) end--;
    out.push(text.slice(i, end));
    i = end;
  }
  return out;
}

/** A backend conversation as agent messages. Tool turns only reach here as text. */
export function agentMessages(messages: ChatMessage[]): AgentMessage[] {
  return messages.map((m) => ({
    role: m.role === "tool" ? "user" : m.role,
    content: m.content,
    ...(m.role === "user" && m.images?.length ? { images: m.images.map(({ mimeType, data }) => ({ mimeType, data })) } : {}),
  }));
}
