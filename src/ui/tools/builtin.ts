// The extension's own tools for the playground: browser automation and web search ported from
// Project05 (mcp/register-tools.js), plus the registry tools that let the model manage tools.
// Definitions are seeded into IndexedDB (registry.ts); the implementations live here, by name.

import * as browser from "./browser";
import * as pageImage from "./page-image";
import * as consoleTools from "./console";
import type { Skill } from "../../shared/skills";
import { SKILL_TOOLS } from "./skills";
import { WORKFLOW_TOOLS, type WorkflowHost } from "./workflow";

export type ToolGroup = "browser" | "web" | "registry" | "workflow" | "skills" | "custom";

type Args = Record<string, unknown>;

export interface ToolContext {
  /** Search the web through the extension (the Tavily key never reaches this page). */
  webSearch(args: Args): Promise<unknown>;
  /** Registry tools (meta.ts) bind these. */
  registry: {
    list(args: Args): Promise<unknown>;
    get(args: Args): Promise<unknown>;
    create(args: Args): Promise<unknown>;
    update(args: Args): Promise<unknown>;
    remove(args: Args): Promise<unknown>;
  };
  /** The open workflow (workflow canvas only). */
  workflow?: WorkflowHost;
  /** The skills this chat has (playground: those switched on; workflow: the block's own), and their script runner. */
  skills?: {
    active(): Promise<Skill[]>;
    runScript(code: string, args: Args, name: string): Promise<unknown>;
  };
}

export interface BuiltinTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  group: ToolGroup;
  /** Default for "Ask before running": on for anything that acts or writes. */
  confirm: boolean;
  /** Optional permissions the tool needs, requested when the user enables it. */
  needs?: { permissions?: chrome.runtime.ManifestPermission[]; origins?: string[] };
  /** Enabled when first seeded (workflow tools only act on the open workflow). */
  defaultEnabled?: boolean;
  run(args: Args, ctx: ToolContext): Promise<unknown> | unknown;
}

const TAB_ID = { type: "integer", description: "Target tab id (defaults to the most recently used web page)" };
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, ...(required.length ? { required } : {}) });
const PAGES = { origins: ["<all_urls>"] };

export const BUILTIN_TOOLS: BuiltinTool[] = [
  {
    name: "web_search",
    group: "web",
    confirm: false,
    description:
      "Search the public web for current information. Returns titles, URLs, and relevant snippets (from Tavily, or a Google results page when Tavily isn't available), plus image URLs when include_images is true. Use when the user asks about recent events, facts you are unsure of, anything that may have changed since training, or wants pictures of something.",
    inputSchema: obj(
      {
        query: { type: "string", description: "Search query" },
        max_results: { type: "integer", description: "Number of results to return (1-10)", minimum: 1, maximum: 10 },
        include_images: { type: "boolean", description: "Also return image URLs (with descriptions when available)" },
      },
      ["query"],
    ),
    run: (args, ctx) => ctx.webSearch(args),
  },
  {
    name: "browser_snapshot",
    group: "browser",
    confirm: false,
    needs: PAGES,
    description:
      "Capture accessibility snapshot of the current page, this is better than screenshot. Returns YAML with element refs like [ref=e5]. Use refs as the target in browser_click.",
    inputSchema: obj({
      tabId: TAB_ID,
      target: { type: "string", description: "Optional element ref from a prior snapshot (e.g. e5) to snapshot a subtree; omit for full page" },
      depth: { type: "integer", description: "Limit the depth of the snapshot tree" },
      boxes: { type: "boolean", description: "Include each element's bounding box as [box=x,y,width,height]" },
      maxChars: { type: "integer", description: "Max snapshot characters to return (default 14000)" },
    }),
    run: browser.browser_snapshot,
  },
  {
    name: "browser_click",
    group: "browser",
    confirm: true,
    needs: PAGES,
    description: "Perform click on a web page. Pass target as a ref from browser_snapshot (e.g. e5) or a CSS selector.",
    inputSchema: obj(
      {
        tabId: TAB_ID,
        target: { type: "string", description: "Element ref from browser_snapshot (e.g. e5) or a CSS selector" },
        element: { type: "string", description: "Human-readable element description (optional)" },
        doubleClick: { type: "boolean", description: "Whether to perform a double click instead of a single click" },
        button: { type: "string", enum: ["left", "right", "middle"], description: "Button to click, defaults to left" },
        modifiers: { type: "array", items: { type: "string", enum: ["Alt", "Control", "Meta", "Shift"] }, description: "Modifier keys to press" },
      },
      ["target"],
    ),
    run: browser.browser_click,
  },
  {
    name: "read_page",
    group: "browser",
    confirm: false,
    needs: PAGES,
    description: "Return visible text from a browser tab.",
    inputSchema: obj({ tabId: TAB_ID, maxChars: { type: "integer", description: "Max characters to return (default 14000)" } }),
    run: browser.read_page,
  },
  {
    name: "get_links",
    group: "browser",
    confirm: false,
    needs: PAGES,
    description: "Return links (text + href) from a browser tab.",
    inputSchema: obj({ tabId: TAB_ID }),
    run: browser.get_links,
  },
  {
    name: "get_page_html",
    group: "browser",
    confirm: false,
    needs: PAGES,
    description:
      "Return raw HTML from a live browser tab (after JS rendering). Omit selector for full document; pass selector for one element's outerHTML. Use before modify_element to pick selectors.",
    inputSchema: obj({
      tabId: TAB_ID,
      selector: { type: "string", description: "Optional CSS selector; omit for full document HTML" },
      maxChars: { type: "integer", description: "Max characters (default 14000)" },
    }),
    run: browser.get_page_html,
  },
  {
    name: "list_tabs",
    group: "browser",
    confirm: false,
    needs: PAGES,
    description: "List open browser tabs (id, title, url, active).",
    inputSchema: obj({}),
    run: browser.list_tabs,
  },
  {
    name: "open_tab",
    group: "browser",
    confirm: true,
    needs: PAGES,
    description: "Open a new browser tab at the given URL.",
    inputSchema: obj({ url: { type: "string", description: "URL to open" } }, ["url"]),
    run: browser.open_tab,
  },
  {
    name: "navigate",
    group: "browser",
    confirm: true,
    needs: PAGES,
    description: "Navigate a tab to a URL.",
    inputSchema: obj({ tabId: TAB_ID, url: { type: "string", description: "URL to navigate to" } }, ["url"]),
    run: browser.navigate,
  },
  {
    name: "click",
    group: "browser",
    confirm: true,
    needs: PAGES,
    description: "Click an element by CSS selector or visible button/link text.",
    inputSchema: obj({ tabId: TAB_ID, selector: { type: "string", description: "CSS selector or visible text to match" } }, ["selector"]),
    run: browser.click,
  },
  {
    name: "type_text",
    group: "browser",
    confirm: true,
    needs: PAGES,
    description:
      'Write text into an input, textarea or rich text editor (contenteditable: Quill, ProseMirror, Lexical…, e.g. the prompt box on gemini.google.com — target ".ql-editor" or its browser_snapshot ref). target can be a wrapper; the editable element inside it is used. Give text, or html for formatted content (the editor keeps what it supports; editors that refuse HTML get it as plain text, reported as htmlAsText). at: "replace" (default), "end" or "start". Returns the field\'s text afterwards. It does not submit: click the send button or press_key Enter.',
    inputSchema: obj({
      tabId: TAB_ID,
      target: { type: "string", description: "Element ref from browser_snapshot (e.g. e5) or a CSS selector for the field or editor" },
      selector: { type: "string", description: "CSS selector (same as target; kept for older callers)" },
      text: { type: "string", description: "Plain text to write; newlines become new lines or paragraphs" },
      html: { type: "string", description: "HTML to write instead of text, into rich editors (plain fields get its text)" },
      at: { type: "string", enum: ["replace", "end", "start"], description: "Replace the content (default), or add at the end or start" },
    }),
    run: browser.type_text,
  },
  {
    name: "press_key",
    group: "browser",
    confirm: true,
    needs: PAGES,
    description:
      'Press keyboard keys on a web page, e.g. "Enter" to submit a search box, "ArrowUp"/"ArrowDown" in menus and games, "Space", "Escape", "Tab", "Backspace", or combinations like "Control+a" / "Shift+Tab". Keys go to the focused element, or to target (a ref from browser_snapshot or a CSS selector), which is focused first. Pass keys for a sequence and repeat to press it several times. Typing, Enter submitting a form, Space/arrow/Page keys scrolling, Tab moving focus and arrows in selects, radios and sliders are carried out; pages that ignore script-made key events (isTrusted) may not react. Returns what each press did and the element focused after.',
    inputSchema: obj({
      tabId: TAB_ID,
      key: { type: "string", description: 'Key or combination: "Enter", "up", "space", "Escape", "a", "F5", "Control+a", "Shift+Tab"' },
      keys: { type: "array", items: { type: "string" }, description: 'A sequence of keys pressed in order, instead of key, e.g. ["ArrowDown", "ArrowDown", "Enter"]' },
      repeat: { type: "integer", description: "Press the key (or the sequence) this many times (default 1; at most 50 presses per call)" },
      target: { type: "string", description: "Optional element ref from browser_snapshot (e.g. e5) or CSS selector to focus before pressing" },
    }),
    run: browser.press_key,
  },
  {
    name: "scroll",
    group: "browser",
    confirm: false,
    needs: PAGES,
    description: 'Scroll the tab one screen "up" or "down".',
    inputSchema: obj({ tabId: TAB_ID, direction: { type: "string", enum: ["up", "down"], description: "Scroll direction" } }),
    run: browser.scroll,
  },
  {
    name: "modify_element",
    group: "browser",
    confirm: true,
    needs: PAGES,
    description:
      "Change DOM content or styles on a tab. Provide selector plus at least one of styles (camelCase CSS), text (textContent), or innerHTML. Set all:true to update up to 100 matches. Reload reverts changes.",
    inputSchema: obj(
      {
        tabId: TAB_ID,
        selector: { type: "string", description: "CSS selector for target element(s)" },
        styles: { type: "object", description: 'CamelCase CSS properties, e.g. { color: "red", fontSize: "2rem" }', additionalProperties: { type: "string" } },
        text: { type: "string", description: "Set element textContent" },
        innerHTML: { type: "string", description: "Set element innerHTML" },
        all: { type: "boolean", description: "Apply to all matching elements (max 100)" },
      },
      ["selector"],
    ),
    run: browser.modify_element,
  },
  {
    name: "execute_script",
    group: "browser",
    confirm: true,
    needs: PAGES,
    description:
      "Run a JavaScript function in the tab (MAIN world: DOM access yes, page JS globals visible). script is a function source string; args is an optional array passed to it. Return value must be JSON-serializable. The page evaluates the string, so pages with Trusted Types or a CSP without 'unsafe-eval' refuse it (\"violates this document's Trusted Type assignment requirements\"); then use read_page, click, type_text and the other browser tools instead. Not for adding UI (panels, buttons, styles) to a page: in a workflow, a page block (location \"page\", api.page) does that and works on those pages.",
    inputSchema: obj(
      {
        tabId: TAB_ID,
        script: { type: "string", description: 'Function source, e.g. "() => document.title" or "(sel) => ..."' },
        args: { type: "array", description: "Optional arguments passed to the function", items: {} },
      },
      ["script"],
    ),
    run: browser.execute_script,
  },
  {
    name: "wait",
    group: "browser",
    confirm: false,
    description: "Pause for a number of milliseconds (max 15000).",
    inputSchema: obj({ ms: { type: "integer", description: "Milliseconds to wait" } }),
    run: browser.wait,
  },
  {
    name: "list_page_images",
    group: "browser",
    confirm: false,
    needs: PAGES,
    description:
      "List the images on a web page: <img>, <canvas>, <video>, inline <svg> and CSS background images, numbered for get_page_image. Each entry has kind, src, alt, natural size, on-screen box, inViewport, sameOrigin and `suggested`, the get_page_image method most likely to work for it.",
    inputSchema: obj({
      tabId: TAB_ID,
      visibleOnly: { type: "boolean", description: "Only images currently in the viewport" },
      limit: { type: "integer", description: "Max images to list (default 50, max 200)" },
    }),
    run: pageImage.list_page_images,
  },
  {
    name: "get_page_image",
    group: "browser",
    confirm: false,
    needs: PAGES,
    description:
      "Get an image from a web page so you can look at it: the image is attached to this tool result (scripts get it as a data: URL in `image`). Pick the element by index (from list_page_images), ref (from browser_snapshot) or CSS selector, or give a url. Methods: " +
      "\"dom\" draws the element on a canvas in the page — exact pixels, works for same-origin images, canvases and video frames, but fails (tainted canvas) on cross-origin images served without CORS; " +
      "\"fetch\" downloads the image URL again from the extension — works for most cross-origin images and CSS backgrounds, but sends no cookies (login-only or hotlink-protected images fail) and canvas/video/svg have no URL; " +
      "\"screenshot\" captures the visible tab cropped to the element — exactly what is shown, works for anything visible (canvas, video, svg), but briefly brings the tab to the front, scrolls the element into view, and includes anything drawn over it; with no element it returns the whole visible page. " +
      "\"auto\" (default) tries them in the order most likely to work and reports what it tried.",
    inputSchema: obj({
      tabId: TAB_ID,
      index: { type: "integer", description: "Image number from list_page_images" },
      ref: { type: "string", description: "Element ref from browser_snapshot (e.g. e5)" },
      selector: { type: "string", description: "CSS selector of the image element" },
      url: { type: "string", description: "Image URL (fetch only), when there is no element to point at" },
      method: { type: "string", enum: ["auto", "dom", "fetch", "screenshot"], description: "How to get it (default auto)" },
      maxSize: { type: "integer", description: "Longest side in px of the returned image (default 1024, max 2048)" },
      format: { type: "string", enum: ["png", "jpeg", "webp"], description: "Encoding (default: PNG for PNG/GIF sources and screenshots when small, else JPEG)" },
    }),
    run: pageImage.get_page_image,
  },
  {
    name: "fetch_url",
    group: "browser",
    confirm: false,
    needs: PAGES,
    description: "Fetch a URL's text content without opening a tab.",
    inputSchema: obj({ url: { type: "string", description: "URL to fetch" }, maxChars: { type: "integer", description: "Max characters (default 12000)" } }, ["url"]),
    run: browser.fetch_url,
  },
  {
    name: "download_file",
    group: "browser",
    confirm: true,
    needs: { permissions: ["downloads"] },
    description:
      "Download a file from a URL directly to the user's Downloads folder (e.g. PDFs that would open inline when clicked). Returns { ok, filename, fileSize } when complete.",
    inputSchema: obj(
      {
        url: { type: "string", description: "HTTP(S) URL of the file to download" },
        filename: { type: "string", description: "Optional filename (relative to Downloads)" },
        saveAs: { type: "boolean", description: "If true, show the system Save As dialog (default false)" },
        timeoutMs: { type: "integer", description: "Max wait for download to finish in ms (default 120000, max 300000)" },
      },
      ["url"],
    ),
    run: browser.download_file,
  },
  {
    name: "get_console_messages",
    group: "browser",
    confirm: false,
    needs: PAGES,
    description:
      "Return console messages from a tab (console.log/warn/error and uncaught exceptions). Capture starts the first time this runs on that tab; earlier messages are not included. Needs the page access the Tools panel requests.",
    inputSchema: obj({
      tabId: TAB_ID,
      level: { type: "string", enum: ["debug", "log", "info", "warn", "error"], description: "Minimum severity to return (default: all)" },
      maxEntries: { type: "integer", description: "Max messages to return (default 100)" },
      clear: { type: "boolean", description: "If true, clear the buffer after reading (default false)" },
      maxChars: { type: "integer", description: "Max characters in the returned payload (default 14000)" },
    }),
    run: consoleTools.get_console_messages,
  },
  {
    name: "clear_console_messages",
    group: "browser",
    confirm: false,
    needs: PAGES,
    description: "Clear buffered console messages for a tab. Capture starts the first time get_console_messages runs on that tab.",
    inputSchema: obj({ tabId: TAB_ID }),
    run: consoleTools.clear_console_messages,
  },
  {
    name: "list_tools",
    group: "registry",
    confirm: false,
    description: "List the tools in the extension's tool registry (built-in and custom), with whether each is enabled.",
    inputSchema: obj({ group: { type: "string", enum: ["browser", "web", "registry", "custom"], description: "Only this group (optional)" } }),
    run: (args, ctx) => ctx.registry.list(args),
  },
  {
    name: "get_tool",
    group: "registry",
    confirm: false,
    description: "Load one tool from the registry: its description, input schema and, for custom tools, its code.",
    inputSchema: obj({ name: { type: "string", description: "Tool name" } }, ["name"]),
    run: (args, ctx) => ctx.registry.get(args),
  },
  {
    name: "create_tool",
    group: "registry",
    confirm: true,
    description:
      "Create a custom tool. code is the body of an async JavaScript function that receives `args` (the parsed arguments) and `api` (api.callTool(name, args) runs another enabled tool) and returns the result. It runs in a sandbox without extension or page access. The tool can be used from the next chat.",
    inputSchema: obj(
      {
        name: { type: "string", description: "Letters, digits, _ or -" },
        description: { type: "string", description: "What the tool does, for the model" },
        inputSchema: { type: "object", description: "JSON Schema of the arguments object" },
        code: { type: "string", description: "Async function body, e.g. \"return { sum: args.a + args.b };\"" },
      },
      ["name", "description", "code"],
    ),
    run: (args, ctx) => ctx.registry.create(args),
  },
  {
    name: "update_tool",
    group: "registry",
    confirm: true,
    description:
      "Edit a tool in the registry. Custom tools: any of description, inputSchema, code, enabled. Built-in tools: description, inputSchema or enabled. Changes apply from the next chat.",
    inputSchema: obj(
      {
        name: { type: "string", description: "Tool to edit" },
        description: { type: "string" },
        inputSchema: { type: "object" },
        code: { type: "string" },
        enabled: { type: "boolean" },
      },
      ["name"],
    ),
    run: (args, ctx) => ctx.registry.update(args),
  },
  {
    name: "delete_tool",
    group: "registry",
    confirm: true,
    description: "Delete a custom tool from the registry. Built-in tools can't be deleted, only disabled.",
    inputSchema: obj({ name: { type: "string", description: "Custom tool to delete" } }, ["name"]),
    run: (args, ctx) => ctx.registry.remove(args),
  },
];

BUILTIN_TOOLS.push(...WORKFLOW_TOOLS, ...SKILL_TOOLS);

export const findBuiltin = (name: string) => BUILTIN_TOOLS.find((t) => t.name === name);
