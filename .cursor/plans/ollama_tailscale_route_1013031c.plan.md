---
name: Ollama Tailscale route
overview: Add a dedicated Ollama server setting so a user-entered URL (for example `http://s-macbook-pro.tail83e352.ts.net:11434`) becomes an inference backend on the existing OpenAI-compatible adapter. Sites stay local-only until the user allows Ollama for that site.
todos:
  - id: normalize-url
    content: Add normalizeOllamaBaseUrl and ollamaProvider in providers.ts
    status: completed
  - id: settings
    content: Store settings.ollama and include it from allProviders when a URL is set
    status: completed
  - id: options-ui
    content: Add Ollama URL, model, Connect (permission + /api/tags), and Disconnect in options
    status: completed
  - id: tests-status
    content: Cover URL normalization and update docs/STATUS.md
    status: completed
isProject: false
---

# Ollama server URL

Inference already posts to `{baseUrl}/chat/completions` through [`openAICompatAdapter`](src/offscreen/adapters/openai-compat.ts). A custom endpoint can do this today, but only if the user types a full OpenAI base such as `http://host:11434/v1`, and that URL cannot be edited afterward. Add a first-class Ollama server whose URL is the setting.

The confirmed shape is `http://s-macbook-pro.tail83e352.ts.net:11434/v1/chat/completions` with a model id such as `qwen3.8-flash-next:125b-mlx`. No API key.

```mermaid
flowchart LR
  options["Options: server URL"] --> perm["Host permission"]
  perm --> tags["GET /api/tags"]
  tags --> settings["settings.ollama"]
  settings --> providers["allProviders id ollama"]
  providers --> router["backendSpec"]
  router --> host["POST /v1/chat/completions"]
```

## URL normalization

Add `normalizeOllamaBaseUrl` in [`src/shared/providers.ts`](src/shared/providers.ts), next to `hostPatternFor`:

- Accept a full URL or a bare host. No scheme means `http://`.
- No explicit port on `http:` means `11434`.
- Path `/` or empty becomes `/v1`. Keep an existing `/v1`. A pasted `.../v1/chat/completions` is trimmed back to `/v1`.
- Reject anything that is not `http:` or `https:`.
- `http://s-macbook-pro.tail83e352.ts.net:11434` stores as `http://s-macbook-pro.tail83e352.ts.net:11434/v1`. `hostPatternFor` already drops the port, so the permission is `http://s-macbook-pro.tail83e352.ts.net/*` (matched via optional `<all_urls>`).

`ollamaProvider(baseUrl, model)` returns a `ProviderDef` with `id: "ollama"`, `adapter: "openai-compat"`, `keyRequired: false`.

## Settings

In [`src/shared/settings.ts`](src/shared/settings.ts):

- `ollama: { url: string; model: string; models: string[] }` on `Settings`, default `{ url: "", model: "", models: [] }`. Merge it in `getSettings` the same way as `local`.
- When `url` is non-empty, `allProviders` inserts that provider before `customProviders`, and `providers.ollama` is `{ enabled: true, model, monthlyTokenCap: 0 }`.
- Empty `url` omits the provider. Router, site checkboxes, and the playground picker already walk `allProviders` / `findProvider`, so no router change. New sites stay `allowedBackends: ["local"]`. The user ticks Ollama under Sites.

## Options UI

In [`src/ui/options.ts`](src/ui/options.ts), add an **Ollama** block in the cloud section (leave “Add an OpenAI-compatible endpoint” for other servers):

- Server URL field, placeholder `http://s-macbook-pro.tail83e352.ts.net:11434`.
- Model field, placeholder `qwen3.8-flash-next:125b-mlx`. After a successful tag list, a select of those names plus the typed id.
- **Connect** parses the URL, calls `chrome.permissions.request({ origins: [hostPattern] })` in that click, then `GET {origin}/api/tags` from the options page. Save `models` from `models[].name`. If tags fail, still save the URL and show the error so a typed model id can be used.
- **Disconnect** clears `settings.ollama` and `providers.ollama`.
- Short note: this browser must be on the tailnet, and Ollama must listen beyond localhost (`OLLAMA_HOST=0.0.0.0:11434`).

Do not put this hostname in `DEFAULT_SETTINGS`. It is only the placeholder.

## Tests and status

- Unit tests for `normalizeOllamaBaseUrl`: bare host, host with port, `/v1`, pasted chat-completions URL, non-http rejection. `allProviders` includes `ollama` only when `url` is set.
- Update the Ollama line in [`docs/STATUS.md`](docs/STATUS.md): manual server URL is supported; mDNS discovery stays unstarted.

On approval, copy this plan into `docs/` with the execution timestamp before editing code.
