# Chrome LLM platform — Chrome extension

An MV3 Chrome extension that serves a language model — running locally in the browser, or through the user's own cloud API keys — to websites the user approves, via a Prompt API–compatible `window.LanguageModel`. Web apps code against the standard API once; the extension supplies the model, loaded a single time and shared across every tab and site.

It is also a toolkit for the user's own work in the browser: a **playground** chat with browser-automation and web-search tools, **Build mode** for building small apps and automations out of blocks with an LLM's help, and a **module bank** of JavaScript libraries (PDF, charts, 3D, …) that apps and approved sites can use.

- **For web developers:** jump to [Using the backend from a web app](#using-the-backend-from-a-web-app).
- **For extension developers:** see [Development](#development), [`docs/BUILD_PLAN.md`](docs/BUILD_PLAN.md) (the plan) and [`docs/STATUS.md`](docs/STATUS.md) (what is built).

```js
const session = await LanguageModel.create();
console.log(await session.prompt("Write a haiku about browsers"));
```

---

## Contents

1. [How it works in one minute](#how-it-works-in-one-minute)
2. [Features at a glance](#features-at-a-glance)
3. [Installing the extension](#installing-the-extension)
4. [Using the backend from a web app](#using-the-backend-from-a-web-app)
   - [What the end user has to do first](#1-what-the-end-user-has-to-do-first)
   - [Detecting the API](#2-detecting-the-api)
   - [Checking availability](#3-checking-availability)
   - [Creating a session](#4-creating-a-session)
   - [Prompting](#5-prompting)
   - [Streaming](#6-streaming)
   - [Conversations and context](#7-conversations-and-context)
   - [Cancelling](#8-cancelling)
   - [Cloning and destroying sessions](#9-cloning-and-destroying-sessions)
   - [Tool calling](#10-tool-calling)
     - [Web search](#web-search-extension-only)
     - [Module tools](#module-tools-extension-only)
   - [Model information](#11-model-information)
   - [Errors](#12-errors)
   - [Limits](#13-limits)
   - [Falling back when there is no model](#14-falling-back-when-there-is-no-model)
   - [Complete example](#15-complete-example)
   - [Testing your integration](#16-testing-your-integration)
   - [API reference](#api-reference)
   - [Security and privacy notes for app developers](#security-and-privacy-notes-for-app-developers)
5. [Playground and extension tools](#playground-and-extension-tools)
6. [Build mode](#build-mode)
7. [Module bank](#module-bank)
8. [Local agents (ACP) and `chrome-llm-agent-helper`](#local-agents-acp-and-chrome-llm-agent-helper)
9. [Architecture](#architecture)
10. [Development](#development)

---

## How it works in one minute

- Your page calls the standard [Prompt API](https://github.com/webmachinelearning/prompt-api) (`LanguageModel.create()`, `session.prompt()`, …). No SDK, no API key and no server are needed on your side.
- The extension injects `window.LanguageModel` **only into sites the user has enabled**, and asks the user's consent the first time your site creates a session.
- Requests travel from your page to the extension, which runs the model the user picked: an on-device model (Transformers.js, WebLLM, wllama or Chrome's built-in Gemini Nano) or a cloud provider using **the user's own key** (Anthropic, OpenAI, Gemini, xAI, DeepSeek, OpenRouter, Ollama or any OpenAI-compatible endpoint).
- Your page receives only the model's text output.

Code written for Chrome's native Prompt API runs unchanged on the extension, and the other way round.

## Features at a glance

| Area | What you get |
| --- | --- |
| **Models** | 86 local models from 0.26B to 122B parameters on Transformers.js, WebLLM, wllama (GGUF, WebGPU or CPU) or Chrome's built-in Gemini Nano, including vision and reasoning models; cloud models from Anthropic, OpenAI, Gemini, xAI, DeepSeek, OpenRouter, Ollama or any OpenAI-compatible server, with the user's own keys (optionally locked with a passphrase) |
| **For websites** | `window.LanguageModel` (Prompt API: sessions, streaming, abort, clone, tool calling), plus `window.localLLM` for model listing and choice, opt-in reasoning, web search with images, and module tools |
| **Control** | Sites are off until enabled; consent per site (Always / Allow once / Deny); per-site backends, rate limits, session limits and daily token caps; monthly caps per provider; a usage log without prompt text; force stop from the side panel |
| **Playground** | A chat page inside the extension: any backend, image input, Markdown and LaTeX, raw request/response views with an editable next request, and the extension's own tools |
| **Extension tools** | Browser automation on your tabs (snapshot, click, type, including rich editors, press keys, scroll, read pages, run scripts, console), web search (Tavily or a Google fallback), fetch and download, your own sandboxed JavaScript tools, and tools that let the model create tools |
| **Build mode** | A canvas of blocks (code with an optional UI) that run once or live, with typed inputs and outputs, variables, datasets and files; each block runs on the canvas, in the side panel or in its own tab; an LLM chat that builds, runs and tests the app for you; export and import as `.workflow.json` / `.block.json` |
| **Module bank** | Classic/UMD JavaScript libraries from URLs, uploads or presets (three.js, PDF.js, pdf-lib, Chart.js), used as libraries in app blocks or as tools the model, apps and granted sites can call |
| **Local agents (ACP)** | Connect local agent CLIs (**Grok CLI**, **Codex**, **Claude Code**, **Antigravity**) through the [`chrome-llm-agent-helper`](https://www.npmjs.com/package/chrome-llm-agent-helper) npm package over ACP and a local MCP server: plain-model backends and dedicated Agent chats in Chat and Build, with each CLI's own tools disabled and never exposed to websites |

## Installing the extension

### From a release (no build tools)

Until it is published on the Chrome Web Store:

1. Download `chrome-llm-platform-<version>-unpacked.zip` from the repository's [Releases](https://github.com/gosienna/Project14_ChromeLLMBackend/releases) page and unzip it.
2. Open `chrome://extensions`, turn on **Developer mode** and click **Load unpacked**, then choose the unzipped folder.
3. A welcome page opens with three steps: pick a model (it suggests one for your computer and downloads it), open the side panel, and add a `.workflow.json` someone shared with you. It's also under Settings → **Setup guide**.

To update, unzip the new release over the same folder and click the reload icon on the extension's card; apps and settings stay. Maintainers publish a release by pushing a tag that matches `src/manifest.json`'s version (`git tag v1.0.1 && git push origin v1.0.1`): `.github/workflows/release.yml` builds both zips (`npm run pack:unpacked` for Load unpacked, `npm run pack` for the store) and attaches them.

### The app gallery

`docs/index.html` (served by GitHub Pages from `/docs`) is a public landing page: install steps, the release download, and sample apps from `docs/gallery/`. With the extension connected it adds one in a click (**Open in extension** → My apps → the install review); otherwise each card has **Copy link** to paste into My apps. To add an app to the gallery, export it, put the file in `docs/gallery/` and list it in `docs/gallery/index.json` (`npm test` checks that every listed file imports). The page finds the extension by the ids in `docs/gallery/extension-ids.json` (empty until the store listing exists and `drive.config.json` `dev.key` is set); until then, unpacked users paste their extension's ID on the page once.

### From source

```bash
npm install                 # .npmrc sets ignore-scripts (skips onnxruntime-node's binary download)
npm run fetch:webllm-libs   # bundle WebLLM model libraries (store policy: no remote code)
npm run build               # -> dist/
```

1. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose `dist/`.
2. Click the toolbar icon: the extension opens in Chrome's side panel, with **My apps**, **Site**, **Playground**, **Build**, **Skills** and **Settings** views (**Open in tab ↗** moves the current view to a tab). A release install starts with only **My apps** and **Settings**; Settings → Limits and compatibility → **Developer mode** shows the rest. **My apps** lists your apps as tiles: **Run** opens one full size (its main block, chosen under the app's settings as *My apps opens*, with an *App icon*), **Review** shows the install review for one you added but haven't allowed yet, **Edit** opens its canvas. In **Settings**, pick a local model. Optionally click **Download / load** to fetch the weights now. Otherwise they download on first use (Qwen2.5 0.5B, about 480 MB).
3. Optional: under **Cloud providers**, enable a provider, pick a model and paste your API key. The model picker and the **Models** tables list each provider's current and legacy models with input → output types, context size, reasoning, tool calling and list price (any other model id can be typed in). Defaults: Claude Haiku 5.5, GPT-6 Luna, Gemini 3.8 Flash, Grok 4.3, DeepSeek V4.1 Flash, OpenRouter Auto.
4. To try it out, open the side panel's **Playground** view. It's a chat inside the extension, and its browser tools act on the page next to the panel. Pick the local model or any enabled provider, and attach, paste or drop images. Images work with cloud providers, Chrome's built-in model and local vision models (shown as `text+image→text` in the options). Replies render Markdown (headings, lists, tables, code, links) and LaTeX math (`$…$`, `\(…\)`, `$$…$$`, `\[…\]`, via bundled KaTeX); Session options can switch to plain text. Each reply has a **Raw** view with the exact request the model received and its raw response for every tool round, and **Show raw** previews the next request; **Edit JSON** lets you change it before sending. The **Tools** panel gives the model the extension's own tools: browser automation on your tabs, web search (Tavily with a key from options → Tools, or a Google results page as fallback), tools you write (sandboxed JavaScript), and registry tools that let the model create and edit tools. They're off until you enable them, risky ones ask before each run, and websites never get them. Playground conversations aren't tied to a website and aren't saved.
5. For Build mode, open the side panel's **Build** view. An app opens inside the panel; **⤢ Open in window** moves it to a window the size of the screen, since an extension can't widen the side panel. See [Build mode](#build-mode).

Requires Chrome 116 or later. Local models run fastest with WebGPU; without it the extension falls back to CPU (wllama). Models larger than about 3.5 GB (up to Qwen3.5 122B) run on wllama with WebGPU and need Chrome 137+ (JSPI and Memory64) and enough GPU memory: unified memory on Apple Silicon, VRAM elsewhere.

---

## Using the backend from a web app

### 1. What the end user has to do first

`window.LanguageModel` does not exist on your site until the user does both of these:

1. **Enable the site.** On your site, they click the extension's toolbar icon, and in the side panel's **Site** view choose **Enable on this site** and accept Chrome's permission prompt, then reload. They can also add the site on the options page.
2. **Grant consent.** The first time your page calls `LanguageModel.create()`, the extension shows a dialog: **Always allow**, **Allow once (this tab)** or **Deny**.

Until step 1, the extension is invisible to your site: it can't be detected at all. Tell your users what to do, for example with an "Enable local AI" hint that links to these steps.

### 2. Detecting the API

The extension injects its script as the page starts loading, so `LanguageModel` is normally defined before your own scripts run:

```js
if ("LanguageModel" in window) {
  // Native Chrome Prompt API or this extension
}

const isExtension = "localLLM" in window; // only the extension defines window.localLLM
```

If your code may run very early, for example from an inline script in `<head>`, wait for the extension's ready event:

```js
function waitForLanguageModel(timeout = 500) {
  if ("LanguageModel" in window) return Promise.resolve(window.LanguageModel);
  return new Promise((resolve) => {
    const done = () => resolve(window.LanguageModel ?? null);
    window.addEventListener("localllm:ready", done, { once: true });
    setTimeout(done, timeout);
  });
}
```

The [`@local-llm/web`](#14-falling-back-when-there-is-no-model) helper does this for you.

**Chrome's built-in model:** if the browser already provides a native `LanguageModel`, the extension leaves it alone. Your page talks to Chrome's model directly unless the user turns on **Override Chrome's native LanguageModel** in the extension's settings.

### 3. Checking availability

```js
const status = await LanguageModel.availability();
```

| Value | Meaning for your site |
| --- | --- |
| `"available"` | Ready. The model is downloaded, or the site uses a cloud backend. |
| `"downloadable"` | Usable, but `create()` will first either ask the user for consent or download the model. Show a progress UI (see below). |
| `"downloading"` | A download is already in progress. |
| `"unavailable"` | The user denied your site, or no backend can run on this device. Use your fallback. |

An origin that hasn't been granted consent yet always sees `"downloadable"`, never `"available"`, so that it doesn't learn the user's model state.

`LanguageModel.params()` returns `{ defaultTopK, maxTopK, defaultTemperature, maxTemperature }` for the backend in use.

### 4. Creating a session

```js
const session = await LanguageModel.create({
  initialPrompts: [
    { role: "system", content: "You are a concise assistant for a recipe site." },
    { role: "user", content: "What is a roux?" },
    { role: "assistant", content: "Equal parts fat and flour cooked together to thicken sauces." },
  ],
  temperature: 0.7, // optional; if you set one of temperature/topK, set both
  topK: 3,
  signal: abortController.signal, // optional
  monitor(m) {
    m.addEventListener("downloadprogress", (e) => {
      progressBar.value = e.loaded; // 0 … 1
    });
  },
});
```

- `create()` resolves once the user has consented and the model is loaded. On the first call this can take a while: the consent dialog, then possibly a model download of several hundred MB.
- `initialPrompts` may start with **one** `system` message; the rest are example turns.
- Options are validated: an unknown role, `temperature` outside 0–2 or a lone `temperature`/`topK` throws.
- Only text is supported. Passing `expectedInputs` or `expectedOutputs` with a type other than `"text"` throws `NotSupportedError`.

### 5. Prompting

```js
const answer = await session.prompt("How do I keep it from going lumpy?");
```

Input can be a string or an array of messages:

```js
await session.prompt([
  { role: "user", content: "Translate to French:" },
  { role: "user", content: [{ type: "text", value: "Good morning" }] },
]);
```

The session remembers the conversation: each `prompt()` sees all previous turns.

Not supported yet: `responseConstraint` (JSON-schema structured output, planned for v2) throws `NotSupportedError`.

### 6. Streaming

`promptStreaming()` returns a `ReadableStream<string>` of text **deltas**, meaning each chunk is new text to append:

```js
output.textContent = "";
for await (const chunk of session.promptStreaming("Explain WebGPU in two paragraphs")) {
  output.textContent += chunk;
}
```

Local and cloud backends stream the same way. Cancelling the stream, for example by breaking out of the loop or calling `reader.cancel()`, stops generation.

#### Reasoning (extension only)

By default a page gets the answer only. To also see a reasoning model's thinking, opt in when you create the session and pass `onReasoning` to `prompt()` or `promptStreaming()`:

```js
const session = await LanguageModel.create({ reasoning: true });
for await (const chunk of session.promptStreaming("Why is the sky blue?", {
  onReasoning: (text) => (thinking.textContent += text), // deltas, kept out of the answer
})) {
  output.textContent += chunk;
}
```

Clones of an opted-in session keep the opt-in. Models that don't reason never call `onReasoning`. Chrome's native API ignores both options.

### 7. Conversations and context

```js
session.inputUsage;  // tokens used by the conversation so far
session.inputQuota;  // the session's maximum (contextUsage / contextWindow are aliases)

await session.measureInputUsage("How long is this?"); // count tokens without sending

await session.append([{ role: "user", content: "Context: the user is vegetarian." }]); // add without generating
```

When a conversation outgrows `inputQuota`, the oldest non-system turns are dropped. If a single prompt is larger than the quota by itself, it rejects with `QuotaExceededError`. The quota is the smaller of the model's context window and the user's **Local model max context tokens** setting (default 8192) for local models. Cloud models use their own context window, and their replies their own output limit.

Token counts come from the model's tokenizer with Transformers.js. For other backends they are estimates (about 4 characters per token).

### 8. Cancelling

Every call takes an `AbortSignal`:

```js
const ac = new AbortController();
stopButton.onclick = () => ac.abort();

try {
  const text = await session.prompt("Write a long story", { signal: ac.signal });
} catch (e) {
  if (e.name === "AbortError") console.log("stopped by user");
  else throw e;
}
```

Aborting stops the generation in the extension: a local model stops generating and a cloud request is cancelled. An aborted turn is not added to the conversation.

### 9. Cloning and destroying sessions

```js
const branch = await session.clone(); // copy of the conversation so far; then independent
await branch.prompt("Alternative answer?");

session.destroy(); // frees the session; any in-flight request rejects with AbortError
```

Always call `destroy()` on sessions you no longer need. Each site may have only **2** open sessions by default. Sessions are also freed automatically when the tab is closed or navigates away.

### 10. Tool calling

Give the session tools at `create()`, in the same shape as Chrome's native Prompt API. When the model decides to use a tool, the extension calls your `execute()` in the page, passes the result back to the model, and `prompt()` resolves with the final answer. Your functions never leave the page; the extension only sees each tool's name, description and input schema.

```js
const session = await LanguageModel.create({
  tools: [
    {
      name: "getWeather",
      description: "Current weather for a city",
      inputSchema: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
      },
      async execute({ city }) {
        const res = await fetch(`/api/weather?city=${encodeURIComponent(city)}`);
        return JSON.stringify(await res.json()); // a string; other values are JSON-encoded
      },
    },
  ],
});

console.log(await session.prompt("Should I take an umbrella in Paris today?"));
```

- **It works with every backend.** Cloud providers (Anthropic, OpenAI-compatible, Gemini) and local GGUF models whose chat template supports tools use their **native** tool calling, except OpenAI's GPT-6 models, which can't call tools over Chat Completions and use prompted calling. Every other local model uses **prompted** tool calling: the tools are described in the system prompt and the model's `<tool_call>` replies are parsed. Prompted calling depends on the model following instructions, so small models may skip tools or call them badly. `localLLM.info()` reports `tools: "native" | "prompted"` for the current backend, and the options page shows the mode per model and engine.
- **Calls run in parallel** when the model asks for several at once. A model may chain up to 8 rounds of tool calls per prompt (Settings → Limits → Tool rounds per message, 1–100), and is told how many it has left during the last three. At the limit, the playground and app chats ask whether to continue for more rounds or answer now; on websites the model must answer without tools.
- **If `execute()` throws,** the model receives `Error: <message>` as the result and can recover or explain.
- **Aborting** the prompt's `signal`, or destroying the session, cancels a prompt that's waiting on a tool. Your `execute()` keeps running; check your own signal if it does long work.
- **Tool results become model input,** and they count toward the context window and the site's token limits. Return only what the model needs.
- `clone()` keeps the tools. Tools must have unique names made of letters, digits, `_` or `-`, and a session can have at most 32. Malformed tools make `create()` throw a `TypeError`.

#### Web search (extension only)

If the user ticks **Allow web search** for your site (options → Sites), your page can search the web through the extension. You can call it directly, or hand the model a ready-made tool:

```js
if (window.localLLM?.capabilities?.search) {
  // Direct: up to 10 results.
  const { provider, results, note } = await localLLM.search("chrome prompt api", { maxResults: 5 });
  // results: [{ title, url, snippet, score }]; provider: "tavily" | "google"

  // With images: also returns images: [{ url, description?, sourceUrl?, thumbnail?, width?, height? }]
  const { images } = await localLLM.search("eiffel tower", { maxResults: 5, includeImages: true });

  // In the model's tool loop: a page-declared tool whose execute() calls localLLM.search().
  const session = await LanguageModel.create({ tools: [localLLM.webSearchTool()] });
  const answer = await session.prompt("What changed in the latest Chrome release? Cite your sources.");
}
```

- **Providers.** The extension uses Tavily with the user's key. When there's no key, or Tavily rejects it or is out of credits (401/403/429/432/433, a 5xx or a network failure), it opens a Google results page in a minimized window, reads the results and closes the window. That fallback needs the user to grant access to google.com (options → Tools). `note` says why the fallback was used.
- **Images.** With `includeImages: true` (or `include_images` in the tool call), Tavily is asked for images with descriptions (same credit). The Google fallback opens the Images tab in the same minimized window after the web results and reads the top results' original image urls. If that page can't be read, you still get the web results, with `images: []` and a `note`.
- **Keeping images.** `localLLM.fetchImage(url)` resolves to `{ url, type, blob }` for an image url this site's own `search()` returned (others are refused with `NotAllowedError`). PNG, JPEG, GIF, WebP, AVIF or BMP up to 8 MB; 30 downloads per minute. Hosts that don't allow cross-site downloads need the user to grant **Images for sites** (options → Tools).
- **Gating.** Search needs the same consent as the model (Always, or an Allow-once grant in the visible tab) **and** the site's web search switch, which is off by default. Without it, `search()` rejects with `NotAllowedError`.
- **Limits.** 10 searches per minute per site (`QuotaExceededError`). Google searches run one at a time, and Google may ask for verification (`NetworkError`).
- `webSearchTool({ name?, maxResults? })` returns `{ name: "web_search", description, inputSchema, execute }`; the result the model sees is the `search()` response as JSON. `@local-llm/web` offers the same as `webSearchTool(found)` and `found.search`.

#### Module tools (extension only)

The user can give your site tools from their [module bank](#module-bank), for example `pdf_extract_text`, `pdf_merge` or `chart_render_png`. Grants are per site and per module, and off by default (options → Tools → Modules, or options → Sites).

```js
if (window.localLLM?.capabilities?.moduleTools) {
  // Ready-made tools for the model; `only` keeps the named tools or modules.
  const tools = await localLLM.moduleTools({ only: ["pdfjs"] });
  const session = await LanguageModel.create({ tools });

  // Or call one directly.
  const png = await localLLM.callModuleTool("chart_render_png", {
    config: { type: "bar", data: { labels: ["A", "B"], datasets: [{ data: [3, 5] }] } },
  }); // a data: URL
}
```

- The tools run in the extension's sandbox (no extension APIs, one sandbox per site). Your page never sends code; it names a tool, and only the JSON result comes back. Images come back as `data:` URLs.
- `moduleTools()` resolves to an empty list when the user granted nothing. A tool your site isn't granted rejects with `NotAllowedError`.
- A module's code tool (`<module>_run`, model-written code against the library) needs a separate grant.
- Model consent still applies. 30 calls per minute per site, results up to 1 MB. `@local-llm/web` mirrors both as `found.moduleTools` and `found.callModuleTool`.

### 11. Model information

The extension adds a small non-standard namespace, which is absent with Chrome's native API:

```js
if (window.localLLM) {
  const info = await window.localLLM.info();
  // { name: "Qwen2.5 0.5B Instruct (default)", backend: "webllm", images: false, tools: "prompted", version: "1.0.0" }
  // backend is the local engine ("transformers" | "webllm" | "wllama" | "nano"), or the provider name for cloud
}
```

#### Listing the models your site can run

`localLLM.models()` lists the models your site can use **right now**:

- local models whose weights are already downloaded and that can run on this device
- cloud models from providers that the user has set up with an API key and allowed for your site

Your site only sees the backends the user allowed for it, which is the local model alone by default. You never learn about other providers the user has keys for. Models that would need a download first are not listed. If the user denied your site, the list is empty.

```js
const models = await window.localLLM.models(); // the default model comes first
// [
//   { id: "local:qwen3-0.6b", name: "Qwen3 0.6B", backend: "local", provider: "Local", engine: "wllama",
//     default: true, input: ["text"], output: ["text"], contextWindow: 40960, inputQuota: 8192,
//     maxOutputTokens: 8192, reasoning: "hybrid", tools: "native", price: { input: 0, output: 0 }, sizeMB: 378 },
//   { id: "anthropic:claude-haiku-5-5", name: "Claude Haiku 5.5", backend: "anthropic", provider: "Anthropic",
//     default: false, input: ["text", "image", "pdf"], output: ["text"], contextWindow: 1000000, inputQuota: 8192,
//     maxOutputTokens: 8192, reasoning: "hybrid", tools: "native",
//     price: { input: 0.1, output: 0.5, cachedInput: 0.01, long: { above: 100000, input: 0.5, output: 2.5 }, asOf: "2026-10-20" } },
// ]
```

| Field | Meaning |
| --- | --- |
| `id` | `"local:<model>"` or `"<provider>:<model>"`; pass it to `create({ model })` |
| `name`, `provider`, `backend` | Display name, `"Local"` or the provider's name, and `"local"` or the provider id |
| `engine` | Local models only: `"webllm"`, `"transformers"`, `"wllama"`, `"nano"` or `"dummy"` |
| `default` | What `create()` uses when you don't pass `model` |
| `input`, `output` | What the model accepts (`text`, `image`, `audio`, `video`, `pdf`) and produces (`text`). Pages can send text only for now |
| `contextWindow` | The model's maximum context in tokens |
| `inputQuota` | The context a session actually gets: the smaller of `contextWindow` and the user's limit |
| `maxOutputTokens` | The longest reply a session allows |
| `reasoning` | `"hybrid"` (can skip thinking) or `"always"`; absent for models that don't reason. Your page gets the answer only, unless it opts in with `create({ reasoning: true })` |
| `tools` | `"native"` or `"prompted"` tool calling |
| `price` | List price in USD per million tokens (`input`, `output`, optional `cachedInput`, `long` for long-prompt rates, `note`, `asOf`). Local models are `{ input: 0, output: 0 }`; `null` means unknown, or that the price depends on where a router sends the request |
| `sizeMB`, `legacy` | Download size of a local model; an older cloud model the provider still serves |

#### Choosing a model

Pass a listed `id` to `create()`. Chrome's native API ignores the option.

```js
const session = await LanguageModel.create({ model: "anthropic:claude-haiku-5-5" });
```

- The extension accepts only ids from your site's current list. Any other id rejects with `NotSupportedError`.
- A model you choose is used as is: the extension never falls back to another backend for it.
- The first `create()` still shows the consent dialog. It names the model you chose, and for cloud models it warns that prompts leave the device.
- Only one local model is loaded at a time. If sites use different local models, the extension reloads weights between their turns, which is slow for large models.

### 12. Errors

All failures reject with a `DOMException`. Check `error.name`:

| `name` | When | Suggested handling |
| --- | --- | --- |
| `NotAllowedError` | The user denied consent or revoked the site; a background tab tried to use the model without "Always" consent; a cloud key is missing or locked; `localLLM.search()` without the site's web search switch, or with no search provider set up; a module tool the site isn't granted | Fall back; explain how to enable |
| `QuotaExceededError` | Too many open sessions; a per-minute, daily or monthly token limit reached; a prompt larger than the context window | Destroy unused sessions, retry later, or shorten input |
| `AbortError` | Your `signal` was aborted, or the session was destroyed | Usually ignore |
| `InvalidStateError` | The session was destroyed, or the extension restarted and lost it | Create a new session |
| `NotSupportedError` | Non-text modality; `responseConstraint`; no model can run on this device; `create({ model })` with an id that isn't in `localLLM.models()` | Fall back, or list the models again |
| `NetworkError` | A cloud provider was unreachable or returned an error | Retry or fall back |
| `DataError` | A cloud provider rejected the request (for example an invalid model name) | Fall back |
| `OperationError` | The extension restarted mid-request, or an internal error | Retry once with a new session |

Invalid arguments, such as a bad role or a malformed message array, throw a plain `TypeError`.

### 13. Limits

The user can change all of these in the extension's options; the defaults are:

| Limit | Default | Error when exceeded |
| --- | --- | --- |
| Open sessions per site | 2 | `QuotaExceededError` on `create()`/`clone()` |
| Tokens per minute per site | 20,000 | `QuotaExceededError` on `prompt()` |
| Tokens per day per site | 200,000 | `QuotaExceededError` |
| Max context per session (local models) | 8,192 tokens; can be set to unlimited | Oldest turns dropped; `QuotaExceededError` if one prompt is too large |
| Max output per reply (local models) | 16,384 tokens; can be set to unlimited | Reply stops at the cap |
| Context and output for cloud models | The model's own limits | Not configurable |
| Monthly tokens per cloud provider | Unlimited (optional cap; kept value defaults to 2,000,000) | `QuotaExceededError` |
| Web searches per minute per site | 10 (fixed) | `QuotaExceededError` on `localLLM.search()` |
| Module tool calls per minute per site | 30 (fixed) | `QuotaExceededError` on `localLLM.callModuleTool()` |

Also:
- Local generation is queued: one request runs at a time across all sites, so expect some waiting under load.
- Background tabs can only start generation if the user chose **Always allow** for your site.
- Only the top-level page gets the API. Iframes, including same-origin ones, don't.

### 14. Falling back when there is no model

Plan for the model to be missing: the extension isn't installed, the site isn't enabled, the user denied it, or the device can't run a model. The [`@local-llm/web`](packages/web) helper in this repository wraps detection and fallback. It isn't published to npm yet: build it from `packages/web` (`npm run build` there) or copy `packages/web/src/index.ts` into your project.

```js
import { createOrFallback, detect, getLanguageModel } from "@local-llm/web";

detect(); // "native" | "extension" | null, synchronous

const found = await getLanguageModel({ timeout: 500 }); // waits for the extension to inject
if (found) console.log(found.source, await found.info());

// Create a session, or run your fallback with a reason
const session = await createOrFallback({
  create: { initialPrompts: [{ role: "system", content: "Be brief." }] },
  fallback: (reason) => {
    console.warn("No local model:", reason); // "no-implementation" | "unavailable" | "NotAllowedError: …"
    return null;
  },
});
```

A common pattern is to use the local model when present and your own server otherwise:

```js
async function ask(question) {
  const session = await createOrFallback({ fallback: () => null });
  if (!session) {
    const res = await fetch("/api/ask", { method: "POST", body: JSON.stringify({ question }) });
    return res.text();
  }
  try {
    return await session.prompt(question);
  } finally {
    session.destroy();
  }
}
```

### 15. Complete example

A chat box with streaming, a stop button, download progress and fallback, in plain HTML and JavaScript:

```html
<div id="log"></div>
<progress id="dl" max="1" hidden></progress>
<form id="f"><input id="q" autocomplete="off" /><button>Send</button><button type="button" id="stop">Stop</button></form>

<script type="module">
  const log = document.getElementById("log");
  const dl = document.getElementById("dl");
  let session, ac;

  async function getSession() {
    if (session) return session;
    if (!("LanguageModel" in window)) throw new Error("Enable the Chrome LLM platform extension on this site.");
    if ((await LanguageModel.availability()) === "unavailable") throw new Error("No model available.");
    session = await LanguageModel.create({
      initialPrompts: [{ role: "system", content: "You are a helpful, concise assistant." }],
      monitor(m) {
        m.addEventListener("downloadprogress", (e) => { dl.hidden = e.loaded >= 1; dl.value = e.loaded; });
      },
    });
    return session;
  }

  document.getElementById("f").onsubmit = async (e) => {
    e.preventDefault();
    const q = document.getElementById("q").value;
    const out = log.appendChild(document.createElement("p"));
    ac = new AbortController();
    try {
      const s = await getSession();
      for await (const chunk of s.promptStreaming(q, { signal: ac.signal })) out.textContent += chunk;
    } catch (err) {
      if (err.name === "AbortError") return;
      if (err.name === "InvalidStateError") session = null; // lost; recreate next time
      out.textContent = `⚠ ${err.name}: ${err.message}`;
    }
  };
  document.getElementById("stop").onclick = () => ac?.abort();
  addEventListener("pagehide", () => session?.destroy());
</script>
```

### 16. Testing your integration

- **Local origin:** serve your app (for example `http://localhost:3000`), then enable that origin from the toolbar icon or the options page. Ports are respected: enabling `localhost:3000` doesn't enable `localhost:8080`.
- **Without downloading a model:** in the extension's options, set the model to **Echo (test engine, no model)**. Every prompt then returns `Echo #<turn>: <your text>`, which is instant and deterministic, so it suits UI work and automated tests.
- **Conformance page:** `npm run demo`, open http://localhost:8787 and enable that origin. It runs a checklist (availability, create, prompt, streaming, abort, clone, destroy, errors) against whichever implementation is present, the extension or Chrome's native one.
- **Reset consent:** the options page has **Reset consent** and **Revoke** per site, to replay the first-run experience.

### API reference

| Member | Notes |
| --- | --- |
| `LanguageModel.availability(options?)` | `"available" \| "downloadable" \| "downloading" \| "unavailable"`; reflects consent state |
| `LanguageModel.params()` | `{ defaultTopK, maxTopK, defaultTemperature, maxTemperature }` |
| `LanguageModel.create(options?)` | `initialPrompts`, `temperature` + `topK`, `signal`, `monitor`, `expectedInputs`/`expectedOutputs` (text only) |
| `session.prompt(input, { signal })` | Resolves with the full text |
| `session.promptStreaming(input, { signal })` | `ReadableStream<string>` of deltas |
| `session.append(input, { signal })` | Adds messages without generating |
| `session.measureInputUsage(input)` | Token count (`countPromptTokens` alias) |
| `session.inputUsage`, `session.inputQuota` | Also as `contextUsage`, `contextWindow` |
| `session.temperature`, `session.topK` | Effective sampling values |
| `session.clone({ signal })` | Copies the conversation |
| `session.destroy()` | Frees the session |
| `LanguageModel.create({ tools })` | Tools with `execute()`, run in the page; see [Tool calling](#10-tool-calling) |
| `window.localLLM.info()` | Extension only: `{ name, backend, images, tools, version }` |
| `window.localLLM.models()` | Extension only: the models your site can run now; see [Model information](#11-model-information) |
| `LanguageModel.create({ model })` | Extension only: a `localLLM.models()` id; ignored by Chrome's native API |
| `LanguageModel.create({ reasoning: true })` + `prompt*(input, { onReasoning })` | Extension only: deltas of a reasoning model's thinking; see [Reasoning](#reasoning-extension-only) |
| `window.localLLM.search(query, { maxResults, includeImages, signal })` | Extension only, when the user allowed web search for the site: `{ query, provider, results, images?, note? }`; see [Web search](#web-search-extension-only) |
| `window.localLLM.fetchImage(url, { signal })` | Extension only: `{ url, type, blob }` for an image this site's search returned |
| `window.localLLM.webSearchTool({ name, maxResults })` | Extension only: a `web_search` tool for `create({ tools })` |
| `window.localLLM.moduleTools({ only })` | Extension only: the module-bank tools the user granted this site, ready for `create({ tools })`; see [Module tools](#module-tools-extension-only) |
| `window.localLLM.callModuleTool(name, args, { signal })` | Extension only: runs one granted module tool and resolves with its result |
| `window.localLLM.capabilities` | Extension only: `{ search, imageSearch, fetchImage, moduleTools }`, each `true` in versions that offer it |
| `window.localLLM.version`, `window.localLLM.overridesNative` | Extension only |
| `localllm:ready` event on `window` | Fired when the extension's API is injected |
| `localllm:closed` event on `window` | Extension only: the connection closed. `detail.reason` is `"idle"` (no requests for 25s; the page's sessions are destroyed), `"disconnected"` or `"unresponsive"` (reload the page). The next call reconnects |
| Not yet | `responseConstraint`, image/audio input from pages, `quotaoverflow` event |

### Security and privacy notes for app developers

- **Your site never handles keys or model files.** Cloud keys stay inside the extension; your page receives model output only.
- **The user controls the backend.** A site may be served by a local model or by a cloud provider the user allowed for it. Your site can pick among those models with `create({ model })`, but never outside them. When cloud is used, the consent dialog tells the user that prompts leave their device and are billed to their key. Don't assume prompts stay on the device.
- **All scripts on an approved site share access.** Once the user approves your origin, any script running on it can call the model, third-party ads and analytics included. Keep untrusted scripts off pages that use it, or use a dedicated subdomain.
- **No browsing data crosses over.** The API exposes text generation and, where the user allows it, web search results and module tool results. No page content, tabs, history or other extension features. The Google fallback's window runs in the user's profile, so results may be personalized; the page gets only titles, urls and snippets.
- **Usage is visible to the user.** The extension logs origin, time and token counts (never prompt text), and the user can revoke your site at any time. Handle `NotAllowedError` gracefully.

---

## Playground and extension tools

The playground (side panel → **Playground**, or a tab of its own) is the user's own chat with any backend. It isn't tied to a website, and its conversations aren't saved.

- **Chat:** streaming, Stop, New chat, a system prompt and temperature, image input (attach, paste, drop), Markdown and LaTeX rendering, and the reasoning of thinking models.
- **Raw I/O:** each reply's exact request and raw response for every tool round; **Show raw** previews the next request and **Edit JSON** changes it before sending.
- **Tools panel:** all off until enabled, per tool or group. Enabling a group asks for the optional permissions it needs. Tools that act or write, and all custom code, ask before each run (**Ask first**).
  - **Browser:** accessibility snapshot with element refs, click, type (inputs and rich editors such as Quill), press keys (Enter, arrows, Tab, combos), scroll, read the page, links, HTML, tabs, navigate, modify elements, run a script, wait, console messages, fetch a url, download a file.
  - **Web search:** Tavily with a key from options → Tools, otherwise a Google results page in a minimized window.
  - **Custom tools:** JavaScript you write with a JSON Schema (form or raw) runs in a sandbox page with no extension APIs, and can call other tools through `api.callTool`.
  - **Registry tools:** `list_tools`, `get_tool`, `create_tool`, `update_tool`, `delete_tool`, so the model can write its own tools.

Websites never get these tools; they only get the tools they declare, web search and module tools the user granted them.

## Build mode

Build mode (side panel → **Build**) is for building small apps and browser automations with an LLM's help. The list page creates, opens, duplicates, imports, exports and deletes apps; each app opens in the side panel (with **⤢ Open in window**), or in its own tab when the list is open in a tab. See [`docs/workflow-mode.svg`](docs/workflow-mode.svg) and [`docs/workflow-components.svg`](docs/workflow-components.svg).

- **Blocks.** An app is a canvas of blocks connected in run order. A block is code with an optional UI: its private `index.html` (a UI), else its `main.js` (headless). A block runs `once` (to an output, in run order) or `live` (until stopped: listeners, clocks). **Run app** starts the live blocks, then runs the once blocks in order.
- **Inputs and outputs.** A block's interface is its I/O variables, typed (text, long text, number, boolean, select, JSON, image). A block without its own UI shows a generated I/O card with input fields and live outputs.
- **Where blocks run.** Under its node on the canvas, in the side panel's App tab, or in a browser tab of its own, which keeps running when the editor tab closes. Set per app or per block; **Run ▾** moves a running block. A block runs in one place at a time.
- **The `api`.** Every block gets one `api`: `api.in` / `api.out`, `api.llm` (with images), `api.tool` (browser tools and others, in a run tab), `api.tabs`, variables (`api.vars`, with `watch`), datasets (`api.data`), files (`api.files`), modules (`api.module`), `api.done` / `api.fail`, `api.onStop`, `api.ui.resize` and `api.log`. Errors point to the component, line and source line.
- **Components and data.** Scripts, HTML, CSS, datasets and text are global or private to a block. Variables (persistent or reset per run), datasets and binary files (images, audio, PDFs, up to 25 MB each) are stored with the app. The side panel has Chat, Components, Data, Run, App, Modules and Tools tabs.
- **The app chat.** A chat per scope, on its own backend, with tools to read and change the app: create and edit blocks and components, define variables, run, stop and preview blocks, manage files and modules, and `run_tests`. The **Context** panel shows the system prompt, tools and last request the model got. **Diagnostics** saves request timings and ids (never content).
- **Tests.** `*.test.js` components run from the Chat tab (Log) or by the model's `run_tests`. A test can run a block off-screen, set its inputs, drive its UI and read its outputs. Calls are faked (writes discarded, `llm` and tools mocked, tabs blocked) unless a test asks for real ones, which asks the user first.
- **Safety.** Blocks run only in the extension's sandbox page, each in its own frame, acting only in its own scope; they can't call the app tools. Tools called by blocks and the chat ask first, unless the user turns on **Auto-run** for that app.
- **Sharing.** Export an app (`.workflow.json`) or one block (`.block.json`). If the app has binary files, you choose whether they go along. Exports never carry keys, settings, variable values or the auto-run switch, and carry module references instead of module code. Add one from the Build list or the welcome page: **Import file…**, or paste a link (https, a GitHub file page, a gist, Dropbox, or a Google Drive file or folder). An install review then shows what it contains and uses (models, extension tools, the websites its page blocks would run on, libraries): **Install & open** allows its scripts, **Look at the code first** opens it with scripts off until **Allow scripts**. Older version 1 files are converted on import.

## Module bank

Options → Tools → **Modules** keeps JavaScript libraries for the model and your apps.

- **Adding.** From an https URL, an uploaded `.js` file, or a preset (three.js, PDF.js, pdf-lib, Chart.js). Classic/UMD builds only; ES modules are refused. Up to 10 MB a module and 100 MB in all, with sha256 shown per file.
- **Using.** As a library (preloaded as a global in app blocks, or loaded with `api.module(name)`); through task tools (`pdf_extract_text`, `pdf_info`, `pdf_merge`, `pdf_add_text`, `chart_render_png`, editable and testable in the options); or through the optional code tool `<module>_run`, which runs model-written code against the library.
- **Where.** Apps activate modules in their Modules tab; their tools then go to the app chat and to `api.tool`. Websites get a module's tools only when the user grants them per site; see [Module tools](#module-tools-extension-only). Module code always runs in the sandbox page.

## Local agents (ACP) and `chrome-llm-agent-helper`

The extension can talk to local agent CLIs installed on your computer through Chrome native messaging and the [**`chrome-llm-agent-helper`**](https://www.npmjs.com/package/chrome-llm-agent-helper) npm package ([`packages/agent-helper`](packages/agent-helper)).

- **Plain-model ACP backends (`Grok CLI`, `Codex`, `Claude Code`).** Once enabled under **Settings → Local agents**, these agents appear as selectable backends in **Chat** and **Build** over ACP (Agent Client Protocol). Each CLI runs with its own file, shell and web tools turned off.
- **Agent chat (`Antigravity`, `Codex`, `Claude Code`, `Grok CLI`).** Switch between **Model** and **Agent** in **Chat** or in an app's chat in **Build**. The agent runs its own tool loop and receives only the extension's tools (over a loopback MCP server inside the helper, or structured text tool calls for Codex): in Chat it gets the browser/extension tools and skills you switched on; in Build it can list, read and edit app files, preview blocks, read errors and run tests, with **Undo last turn**. Antigravity is available in Agent chat only (not as a plain-model backend).
- **Install and manage with `npx` (Node.js ≥ 22, macOS and Linux).** Turn on **Local agents** in Settings (which requests the optional `nativeMessaging` permission), then install the native host in a terminal:

```bash
# Install the native messaging host for Chrome (Chrome Web Store build)
npx chrome-llm-agent-helper@latest install

# For an unpacked / dev build, pass its 32-letter extension ID from chrome://extensions
npx chrome-llm-agent-helper@latest install --extension-id <your-extension-id>

# Sign in to an agent (grok-cli, codex-cli, claude-code, antigravity)
npx chrome-llm-agent-helper@latest login <agent>

# Or save an API key for an agent instead of signing in
npx chrome-llm-agent-helper@latest key <agent>

# Check the installation and detected agent CLIs
npx chrome-llm-agent-helper@latest doctor

# Remove the helper, Chrome manifest entry, saved keys and sign-ins
npx chrome-llm-agent-helper@latest uninstall
```

`install` copies the bundled helper into its own local folder and registers Chrome's native messaging manifest, so it keeps running even after `npx` clears its cache. To update after a new release, re-run `npx chrome-llm-agent-helper@latest install`.

- **Isolation and safety.** Websites and page blocks can never reach local agents. The helper keeps its own credentials and config isolated from your normal CLI setup, checks CLI versions against tested versions, and fails closed (ending the turn and CLI process) if an agent attempts to call any of its own built-in tools.

---

## Architecture

```
page ── window.LanguageModel (polyfill.js, MAIN world, holds no model)
  │  MessageChannel + per-page nonce
  ▼
content script relay (bridge.js, ISOLATED world: schema check, visibility)
  │  chrome.runtime port
  ▼
service worker (router: origin from port.sender only, consent, rate limits, spend caps)   ← trust boundary
  ├─ chrome.runtime port ──▶ offscreen host (sessions, FIFO queue, one loaded model)
  │    ├─ local:  Transformers.js · WebLLM · wllama · Chrome built-in (Nano) · echo (tests)
  │    └─ cloud:  AnthropicAdapter · GeminiAdapter · OpenAICompatAdapter (OpenAI, xAI, DeepSeek, OpenRouter, Ollama, LM Studio, …)
  └─ native messaging (extension pages only, never websites)
       └──▶ chrome-llm-agent-helper (ACP plain-model runner + loopback MCP server for Agent chats)
```

- The page-side stub only tracks request ids; it holds no model and has no extension privileges.
- The service worker trusts only the origin Chrome reports for the connection, never anything inside a message, and validates every message against a strict schema.
- The offscreen host loads the model once for every tab and site and streams text pieces back up the same path.
- The playground (`ui/playground.html`) and the app pages (`ui/workflow.html`) open their own port to the service worker. Only those extension pages may use it. Because they're the user's own UI, they may pick the backend and attach images, and they skip the site consent gate. Provider spend caps still apply, and keys still stay in the service worker.
- Custom tool code, module code and app blocks run only in the manifest sandbox pages (`ui/tool-sandbox.html`, `ui/app-sandbox.html`): opaque origin, no extension APIs. Module tools for websites run in a sandbox per origin inside the offscreen host.

The full picture is in [`docs/architecture.svg`](docs/architecture.svg). See `CLAUDE.md` for the source layout and the rules each layer follows.

## Development

| Command | What it does |
| --- | --- |
| `npm run build` | Production build to `dist/` (readable, not minified) |
| `npm run watch` | Rebuild on change |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | Vitest unit tests (protocol, policy, limits, SSE, adapters, keystore, helper package) |
| `npm run test:e2e` | Builds `dist-test/` and runs Playwright against the unpacked extension with the echo engine |
| `npm run test:live` | Opt-in: runs the app chat against real backends (Ollama if reachable, Claude if `ANTHROPIC_API_KEY` is set) |
| `npm run agent-helper -- <cmd>` | Builds and runs the local `packages/agent-helper` CLI (`install`, `login`, `logout`, `key`, `doctor`, `uninstall`) |
| `npm run test:agents` | Opt-in: runs real agent CLIs against local mock APIs to verify their own tools stay off and Agent chats expose only extension tools |
| `npm run demo` | Serves the conformance page on http://localhost:8787 |
| `npm run fetch:webllm-libs` | Downloads WebLLM model libraries into `vendor/webllm-libs/` for bundling |
| `npm run pack` | Builds `dist/` and writes `release/local-llm-<version>.zip` for the Chrome Web Store. See [`docs/STORE.md`](docs/STORE.md) |

Further docs: [`docs/BUILD_PLAN.md`](docs/BUILD_PLAN.md), [`docs/STATUS.md`](docs/STATUS.md), [`docs/STORE.md`](docs/STORE.md) (Chrome Web Store notes).
