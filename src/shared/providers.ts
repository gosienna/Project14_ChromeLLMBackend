// Cloud providers. Three adapters cover all of them; most speak the OpenAI-compatible format.

export type AdapterKind = "anthropic" | "gemini" | "openai-compat";

export interface ProviderDef {
  id: string;
  name: string;
  adapter: AdapterKind;
  baseUrl: string;
  defaultModel: string;
  /** Pattern requested through optional_host_permissions when the provider is enabled. */
  hostPattern: string;
  keyRequired: boolean;
}

export const BUILTIN_PROVIDERS: ProviderDef[] = [
  { id: "anthropic", name: "Anthropic", adapter: "anthropic", baseUrl: "https://api.anthropic.com/v1", defaultModel: "claude-haiku-5-5", hostPattern: "https://api.anthropic.com/*", keyRequired: true },
  { id: "openai", name: "OpenAI", adapter: "openai-compat", baseUrl: "https://api.openai.com/v1", defaultModel: "gpt-6-luna", hostPattern: "https://api.openai.com/*", keyRequired: true },
  { id: "gemini", name: "Google Gemini", adapter: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", defaultModel: "gemini-3.8-flash", hostPattern: "https://generativelanguage.googleapis.com/*", keyRequired: true },
  { id: "xai", name: "xAI Grok", adapter: "openai-compat", baseUrl: "https://api.x.ai/v1", defaultModel: "grok-4.3", hostPattern: "https://api.x.ai/*", keyRequired: true },
  { id: "deepseek", name: "DeepSeek", adapter: "openai-compat", baseUrl: "https://api.deepseek.com", defaultModel: "deepseek-flash", hostPattern: "https://api.deepseek.com/*", keyRequired: true },
  { id: "openrouter", name: "OpenRouter", adapter: "openai-compat", baseUrl: "https://openrouter.ai/api/v1", defaultModel: "openrouter/auto", hostPattern: "https://openrouter.ai/*", keyRequired: true },
];

/** Host match pattern for a user-entered base URL (Ollama, LM Studio, Mistral, Groq...). */
export function hostPatternFor(baseUrl: string): string {
  const u = new URL(baseUrl);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("Base URL must be http(s)");
  return `${u.protocol}//${u.hostname}/*`;
}

export function customProvider(id: string, name: string, baseUrl: string, model: string): ProviderDef {
  return { id, name, adapter: "openai-compat", baseUrl: baseUrl.replace(/\/+$/, ""), defaultModel: model, hostPattern: hostPatternFor(baseUrl), keyRequired: false };
}

export const OLLAMA_ID = "ollama";

/** True when the authority in an absolute URL includes an explicit port. */
function hasExplicitPort(absolute: string): boolean {
  const rest = absolute.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const authority = (rest.includes("@") ? rest.slice(rest.lastIndexOf("@") + 1) : rest).split(/[/?#]/)[0] ?? "";
  if (authority.startsWith("[")) return /\]:\d+$/.test(authority);
  return /:\d+$/.test(authority);
}

/**
 * User input for an Ollama server, stored as an OpenAI-compatible base (`…/v1`).
 * A bare host becomes `http://host:11434/v1`. `https://` keeps port 443 unless one was typed.
 */
export function normalizeOllamaBaseUrl(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) throw new Error("Enter the Ollama server URL");
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    throw new Error("Ollama URL is not valid");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("Ollama URL must be http(s)");
  if (!u.hostname) throw new Error("Ollama URL is not valid");
  if (u.protocol === "http:" && !hasExplicitPort(withScheme)) u.port = "11434";
  let path = u.pathname.replace(/\/+$/, "");
  if (path.endsWith("/chat/completions")) path = path.slice(0, -"/chat/completions".length).replace(/\/+$/, "");
  if (path === "") path = "/v1";
  u.pathname = path;
  u.search = "";
  u.hash = "";
  return u.href.replace(/\/+$/, "");
}

/** Model names from an Ollama `GET /api/tags` body. */
export function ollamaModelNames(body: unknown): string[] {
  const models = body && typeof body === "object" && Array.isArray((body as { models?: unknown }).models)
    ? (body as { models: unknown[] }).models
    : [];
  return models.flatMap((m) => {
    const name = m && typeof m === "object" ? (m as { name?: unknown }).name : undefined;
    return typeof name === "string" && name ? [name] : [];
  });
}

export function ollamaProvider(baseUrl: string, model: string): ProviderDef {
  const base = normalizeOllamaBaseUrl(baseUrl);
  return {
    id: OLLAMA_ID,
    name: "Ollama",
    adapter: "openai-compat",
    baseUrl: base,
    defaultModel: model,
    hostPattern: hostPatternFor(base),
    keyRequired: false,
  };
}
