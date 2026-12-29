// Options page: sites, local models, cloud providers and keys, limits, usage log.

import { estimateCost } from "../background/limits";
import { ALL_CAPS, CATALOG, autoSelectEngine, canRun, findModel, ioLabel, toolMode, whyNot, type CatalogModel, type EngineId } from "../shared/catalog";
import { PRICES_AS_OF, cloudIoLabel, fmtTokens, priceLabel, priceNotes, type CloudModel } from "../shared/cloud-models";
import { getProviderModelLists, mergedCloudModels, type ProviderModelLists } from "../shared/provider-models";
import type { HostStatus } from "../shared/host-protocol";
import { deleteKey, disableLock, enableLock, keystoreStatus, lock, setKey, unlock } from "../shared/keystore";
import { BUILTIN_PROVIDERS, OLLAMA_ID, customProvider, hostPatternFor, normalizeOllamaBaseUrl, type ProviderDef } from "../shared/providers";
import {
  allProviders,
  effectiveMaxContext,
  getSettings,
  getSites,
  getUsage,
  normalizeOrigin,
  originPattern,
  saveSettings,
  toolRoundLimit,
  updateSite,
  type Settings,
  type SiteConfig,
} from "../shared/settings";
import { MAX_TOOL_ROUNDS } from "../shared/protocol";
import { fmtMB, fmtTime, h, send } from "./dom";
import { AGENTS, CHAT_AGENTS, getAgentFacts } from "../shared/agents";
import { chatAgentStatus, backendStatus, statusText, type BackendFacts } from "../shared/backend-status";
import { setupControls } from "./backend-setup";
import { listModules } from "../shared/module-store";
import { moduleBankView } from "./module-bank-view";
import "./embed";
import { driveAccountChip } from "./drive/account-chip";
import { siteView } from "./site-view";
import { grantLevel, withGrant, type GrantLevel } from "../shared/modules";

const app = document.getElementById("app")!;
let settings: Settings;
/** Model lists fetched from the built-in providers (router: `models:refresh`). */
let modelLists: ProviderModelLists = {};

const section = (id: string, title: string, ...body: Array<Node | string | null>) =>
  h("section", { id, class: "card" }, h("h2", {}, title), ...body);

// This site and the Google account: built once (they follow the active tab and the sign-in by
// themselves) and kept across the page's re-renders.
const siteBody = h("div", { class: "stack site-view" });
siteView(siteBody, { title: false });
const siteSection = section("site", "This site", siteBody);
const chip = driveAccountChip({ access: "readonly" });
const accountSection = chip
  ? section("account", "Google account",
      h("p", { class: "small muted" }, "Sign in to see the apps shared with you in Google Drive (My apps) and to keep your own apps in your Drive (Build → Drive). Each person signs in with their own account."),
      chip.el)
  : null;

async function save(patch: (s: Settings) => void) {
  patch(settings);
  await saveSettings(settings);
}

const toast = (el: HTMLElement, text: string) => {
  el.textContent = text;
  setTimeout(() => (el.textContent = ""), 3000);
};

/** Shown once after Connect, including when `/api/tags` fails and the URL is still saved. */
let ollamaNotice = "";

/** Model names from the Ollama server. The service worker fetches them; this page's COEP can drop the response. */
async function listOllamaModels(baseUrl: string): Promise<string[]> {
  return send<string[]>({ type: "ollama:tags", origin: new URL(baseUrl).origin });
}

// ---- Sites ------------------------------------------------------------------

async function sitesSection(): Promise<HTMLElement> {
  const sites = await getSites();
  // Bank modules with something a site can call.
  const callable = (await listModules().catch(() => [])).filter((m) => m.tools.length || m.codeTool);
  const providers = allProviders(settings);
  const backendLabel = (id: string) => (id === "local" ? "Local model" : providers.find((p) => p.id === id)?.name ?? id);
  const enabledBackends = ["local", ...providers.filter((p) => settings.providers[p.id]?.enabled || !p.keyRequired).map((p) => p.id)];

  const input = h("input", { placeholder: "app.example.com", size: 32 });
  const msg = h("span", { class: "small muted" });
  const add = async () => {
    let origin: string;
    try {
      origin = normalizeOrigin(input.value.trim());
    } catch (e) {
      return toast(msg, String((e as Error).message));
    }
    const granted = await chrome.permissions.request({ origins: [originPattern(origin)] });
    if (!granted) return toast(msg, "Permission not granted");
    await send({ type: "site:enable", origin });
    render();
  };

  const rows = Object.values(sites).map((site) => {
    const consent = h("span", {}, site.consent === "always" ? "Always" : site.consent === "deny" ? "Denied" : "Ask");
    const backendSel = h("select", {
      onchange: async (e) => {
        const backend = (e.target as HTMLSelectElement).value;
        await updateSite(site.origin, (s) => ({ ...s, backend }));
      },
    }, ...site.allowedBackends.map((b) => h("option", { value: b, selected: b === site.backend }, backendLabel(b))));

    const allowed = h("div", { class: "row small" }, ...enabledBackends.map((b) =>
      h("label", {}, h("input", {
        type: "checkbox",
        checked: site.allowedBackends.includes(b),
        disabled: b === "local",
        onchange: async (e) => {
          const on = (e.target as HTMLInputElement).checked;
          await updateSite(site.origin, (s) => {
            const allowedBackends = on ? [...new Set([...s.allowedBackends, b])] : s.allowedBackends.filter((x) => x !== b);
            return { ...s, allowedBackends, backend: allowedBackends.includes(s.backend) ? s.backend : "local" };
          });
          render();
        },
      }), backendLabel(b)),
    ));

    const cap = h("input", {
      type: "number", min: 0, step: 1000, value: site.dailyTokenCap,
      disabled: !!site.dailyTokenUnlimited,
      onchange: async (e) => {
        const n = Number((e.target as HTMLInputElement).value);
        if (!Number.isFinite(n) || n < 0) return;
        await updateSite(site.origin, (s) => ({ ...s, dailyTokenCap: n }));
      },
    });
    const unlimited = h("label", { class: "small" }, h("input", {
      type: "checkbox",
      checked: !!site.dailyTokenUnlimited,
      onchange: async (e) => {
        const on = (e.target as HTMLInputElement).checked;
        cap.disabled = on;
        await updateSite(site.origin, (s) => ({ ...s, dailyTokenUnlimited: on }));
      },
    }), "Unlimited");
    const fallback = h("label", { class: "small" }, h("input", {
      type: "checkbox", checked: site.allowFallback,
      onchange: async (e) => updateSite(site.origin, (s: SiteConfig) => ({ ...s, allowFallback: (e.target as HTMLInputElement).checked })),
    }), "Fall back to other allowed backends");
    const webSearch = h("label", { class: "small", title: "localLLM.search(): Tavily with your key, or a Google results page in a minimized window" }, h("input", {
      type: "checkbox", checked: !!site.webSearch,
      onchange: async (e) => updateSite(site.origin, (s: SiteConfig) => ({ ...s, webSearch: (e.target as HTMLInputElement).checked })),
    }), "Allow web search");

    const moduleAccess = callable.length
      ? h("details", { class: "small" },
        h("summary", {}, `Module tools (${site.modules?.length ?? 0} on)`),
        ...callable.map((m) => {
          const sel = h("select", { "aria-label": `${m.name} tools for ${site.origin}`, onchange: async () => {
            const level = sel.value as GrantLevel;
            await updateSite(site.origin, (s: SiteConfig) => {
              const next = { ...s };
              const modules = withGrant(s.modules, m.name, level);
              if (modules) next.modules = modules;
              else delete next.modules;
              return next;
            });
          } },
          h("option", { value: "off" }, "Off"),
          h("option", { value: "tools" }, "Tools"),
          ...(m.codeTool ? [h("option", { value: "code" }, "Tools + code tool")] : []));
          sel.value = grantLevel(site.modules, m.name);
          if (sel.value === "code" && !m.codeTool) sel.value = "tools";
          return h("div", { class: "row", title: `localLLM.moduleTools(): ${m.tools.map((t) => t.name).join(", ") || "code tool only"}` }, h("span", {}, m.name), sel);
        }))
      : "";

    return h("tr", {},
      h("td", {}, h("code", {}, site.origin)),
      h("td", {}, consent),
      h("td", {}, backendSel, allowed, fallback, h("div", {}, webSearch), moduleAccess),
      h("td", {}, h("div", { class: "row" }, cap, unlimited)),
      h("td", {},
        h("div", { class: "row" },
          h("button", { onclick: async () => { await send({ type: "site:reset-consent", origin: site.origin }); render(); } }, "Reset consent"),
          h("button", { class: "danger", onclick: async () => { await send({ type: "site:revoke", origin: site.origin }); render(); } }, "Revoke"),
        )),
    );
  });

  return section("sites", "Sites",
    h("p", { class: "muted small" },
      "Enabled sites get window.LanguageModel. Each site asks for consent on first use. New sites use the local model only; ",
      "cloud backends must be allowed per site, and fallback never reaches the cloud unless you allow it here."),
    h("div", { class: "row" }, input, h("button", { class: "primary", onclick: add }, "Enable site"), msg),
    rows.length
      ? h("div", { class: "table-wrap", style: "margin-top:12px" }, h("table", {},
          h("thead", {}, h("tr", {}, ...["Site", "Consent", "Backend", "Daily token cap", ""].map((t) => h("th", {}, t)))),
          h("tbody", {}, ...rows)))
      : h("p", { class: "muted", style: "margin-top:12px" }, "No sites enabled yet."),
  );
}

// ---- Local model ------------------------------------------------------------

const ENGINE_ORDER: EngineId[] = ["webllm", "transformers", "wllama", "nano", "dummy"];
const ENGINE_LABELS: Record<EngineId, string> = {
  webllm: "WebLLM (WebGPU)",
  transformers: "Transformers.js (WebGPU or WASM)",
  wllama: "wllama (GGUF · WebGPU or CPU)",
  nano: "Chrome built-in",
  dummy: "Echo (test)",
};

const fmtSize = (mb: number) => (mb >= 1000 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`);

/** Model picker groups by download size; large models need WebGPU and plenty of GPU memory. */
const MODEL_GROUPS: Array<{ label: string; has: (m: CatalogModel) => boolean }> = [
  { label: "Small", has: (m) => m.sizeMB > 0 && m.sizeMB <= 2500 },
  { label: "Medium (WebGPU recommended)", has: (m) => m.sizeMB > 2500 && m.sizeMB <= 8000 },
  { label: "Large (WebGPU, 8 GB+ GPU memory)", has: (m) => m.sizeMB > 8000 },
  { label: "Built-in and test", has: (m) => m.sizeMB === 0 },
];

async function localSection(): Promise<HTMLElement> {
  const status = await send<HostStatus>({ type: "admin", admin: { op: "status" } }).catch(() => null);
  const caps = status?.caps ?? { webgpu: false, maxBufferMB: 0, jspi: false, mem64: false };
  const est = await navigator.storage.estimate().catch(() => ({ usage: 0, quota: 0 }));
  const model = findModel(settings.local.modelId) ?? CATALOG[0];
  const pin = settings.local.enginePin[model.id] ?? "auto";

  const modelSel = h("select", {
    onchange: async (e) => { await save((s) => (s.local.modelId = (e.target as HTMLSelectElement).value)); render(); },
  }, ...MODEL_GROUPS.map((g) => h("optgroup", { label: g.label }, ...CATALOG.filter(g.has).map((m) =>
    h("option", { value: m.id, selected: m.id === model.id }, `${m.name}${m.sizeMB ? ` · ~${fmtSize(m.sizeMB)}` : ""} · ${ioLabel(m)}${m.tools ? " · tools" : ""}${m.reasoning ? " · reasoning" : ""}`)))));

  // List every engine the model has a build for; ones this device can't run stay visible but disabled.
  const downloaded = status?.downloaded ?? [];
  const engineLabel = (e: EngineId) => `${ENGINE_LABELS[e]}${downloaded.includes(`${e}:${model.id}`) ? " · downloaded" : ""}`;
  const auto = autoSelectEngine(model, caps);
  const engines = ENGINE_ORDER.filter((e) => canRun(model, e, ALL_CAPS));
  const engineSel = h("select", {
    onchange: async (e) => { await save((s) => (s.local.enginePin[model.id] = (e.target as HTMLSelectElement).value as EngineId)); render(); },
  },
    h("option", { value: "auto", selected: pin === "auto" }, `Auto-select → ${auto ? engineLabel(auto) : "none available"}`),
    ...engines.map((e) => {
      const reason = whyNot(model, e, caps);
      return h("option", { value: e, selected: e === pin, disabled: !!reason }, reason ? `${ENGINE_LABELS[e]} — ${reason}` : engineLabel(e));
    }));

  // What the model can do depends on the engine: vision parts and tool calling come with some builds only.
  const active = pin !== "auto" && canRun(model, pin, caps) ? pin : auto;
  const free = (est.quota ?? 0) - (est.usage ?? 0);
  const modelInfo = h("div", { class: "small muted", style: "margin-top:8px" },
    model.sizeMB
      ? h("p", {},
          `${model.params} parameters · ~${fmtSize(model.sizeMB)} download · needs ~${fmtSize(model.minVramMB)} of GPU memory (unified memory on Apple Silicon)`,
          model.reasoning ? " · reasoning model: thinks before answering" : "",
          free > 0 && free < model.sizeMB * 2 ** 20 ? h("strong", {}, ` · only ${fmtMB(free)} of storage free`) : "")
      : null,
    h("div", { class: "table-wrap" }, h("table", {},
      h("thead", {}, h("tr", {}, ...["Engine", "Input → output", "Tool calling"].map((t) => h("th", {}, t)))),
      h("tbody", {}, ...engines.map((e) => {
        const reason = whyNot(model, e, caps);
        return h("tr", {},
          h("td", {}, e === active ? h("strong", {}, `${ENGINE_LABELS[e]} (runs)`) : ENGINE_LABELS[e], reason ? ` — ${reason}` : ""),
          h("td", {}, ioLabel(model, e)),
          h("td", {}, toolMode(model, e) === "native" ? "native" : "prompted"));
      })))),
  );

  const bar = h("progress", { max: 1, value: 0, hidden: true });
  const msg = h("span", { class: "small muted" });
  const download = async () => {
    bar.hidden = false;
    const listener = (m: { type?: string; loaded?: number }) => {
      if (m.type === "download-progress" && typeof m.loaded === "number") bar.value = m.loaded;
    };
    chrome.runtime.onMessage.addListener(listener);
    try {
      await send({ type: "admin", admin: { op: "download", model, engine: pin, maxContext: effectiveMaxContext(settings.limits) } });
      toast(msg, "Model ready");
    } catch (e) {
      toast(msg, String((e as Error).message));
    } finally {
      chrome.runtime.onMessage.removeListener(listener);
      bar.hidden = true;
      render();
    }
  };

  const downloadedRows = (status?.downloaded ?? []).map((key) => {
    const [engine, id] = key.split(":");
    const m = findModel(id);
    return h("tr", {},
      h("td", {}, m?.name ?? id),
      h("td", {}, ENGINE_LABELS[engine as EngineId] ?? engine),
      h("td", {}, m?.sizeMB ? `~${fmtSize(m.sizeMB)}` : "—"),
      h("td", {}, m ? h("button", { class: "danger", onclick: async () => { await send({ type: "admin", admin: { op: "deleteModel", model: m } }); render(); } }, "Delete") : null),
    );
  });

  const reasoning = h("input", {
    type: "checkbox", checked: settings.local.reasoning,
    onchange: (e) => save((s) => (s.local.reasoning = (e.target as HTMLInputElement).checked)),
  });

  const idle = h("input", {
    type: "number", min: 0, value: settings.idleUnloadMinutes,
    onchange: (e) => save((s) => (s.idleUnloadMinutes = Number((e.target as HTMLInputElement).value))),
  });

  return h("div", { id: "local" },
    h("p", { class: "small muted" },
      `WebGPU: ${caps.webgpu ? `yes (max buffer ${caps.maxBufferMB} MB)` : "no — WebLLM unavailable; Transformers.js runs on WASM, wllama on CPU"} · `,
      `large GGUF streaming (JSPI + Memory64): ${caps.jspi && caps.mem64 ? "yes" : "no"} · `,
      `cross-origin isolated: ${status?.crossOriginIsolated ? "yes (multi-threaded WASM)" : "no"} · `,
      `loaded: ${status?.loaded ? `${status.loaded.modelId} on ${ENGINE_LABELS[status.loaded.engine]}` : "none"}`),
    h("div", { class: "row" }, h("label", {}, "Model ", modelSel), h("label", {}, "Engine ", engineSel)),
    modelInfo,
    h("div", { class: "row", style: "margin-top:10px" },
      h("button", { class: "primary", onclick: download }, "Download / load"),
      h("button", { onclick: async () => { await send({ type: "admin", admin: { op: "unload" } }); render(); } }, "Unload"),
      bar, msg),
    h("div", { class: "row", style: "margin-top:10px" }, h("label", {}, "Unload after idle (minutes) ", idle)),
    h("div", { class: "row", style: "margin-top:10px" }, h("label", {}, reasoning, " Let reasoning models think (slower, better answers)")),
    h("p", { class: "small muted", style: "margin-top:10px" }, `Extension storage used: ${fmtMB(est.usage ?? 0)}. Weights are stored once and shared by every site.`),
    downloadedRows.length
      ? h("div", { class: "table-wrap" }, h("table", {}, h("thead", {}, h("tr", {}, ...["Downloaded model", "Engine", "Size", ""].map((t) => h("th", {}, t)))), h("tbody", {}, ...downloadedRows)))
      : null,
  );
}

// ---- Cloud providers ----------------------------------------------------------

type ProviderConfig = Settings["providers"][string];
const CUSTOM_MODEL = "__custom";

const cloudModelLabel = (m: CloudModel) =>
  m.discovered
    ? `${m.name === m.id ? m.id : `${m.name} (${m.id})`}${m.price ? ` · ${priceLabel(m)}` : ""}`
    : `${m.name} · ${cloudIoLabel(m)} · ${m.tools === "native" ? "tools" : "prompted tools"}${m.reasoning ? " · reasoning" : ""} · ${priceLabel(m)}${m.offered === false ? " · not in provider's list" : ""}`;

/** Curated models plus the ones the provider's fetched list adds. */
const providerModels = (providerId: string) => mergedCloudModels(providerId, modelLists[providerId]);

/** "5 min ago", "3 h ago", or the date. */
function ago(t: number): string {
  const min = Math.round((Date.now() - t) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  if (min < 24 * 60) return `${Math.round(min / 60)} h ago`;
  return new Date(t).toLocaleDateString();
}

/** Outcome of the last refresh, shown once next to the Refresh button after the redraw. */
let refreshNotice = "";

/** Asks the providers for their current model lists, then redraws. */
async function refreshModelLists(only?: string[]): Promise<void> {
  try {
    const { lists, skipped } = await send<{ lists: ProviderModelLists; skipped: Record<string, string> }>({ type: "models:refresh", ...(only ? { providers: only } : {}) });
    const name = (id: string) => BUILTIN_PROVIDERS.find((p) => p.id === id)?.name ?? id;
    const asked = BUILTIN_PROVIDERS.filter((p) => (!only || only.includes(p.id)) && !skipped[p.id]).map((p) => p.id);
    const failed = asked.filter((id) => lists[id]?.error).map((id) => name(id));
    // Without a key a provider was never set up; only say so when it was asked for or is enabled.
    const notes = Object.entries(skipped).filter(([id]) => only || settings.providers[id]?.enabled).map(([id, why]) => `${name(id)}: ${why}`);
    refreshNotice = [
      asked.length ? `Updated ${asked.length - failed.length} of ${asked.length}${failed.length ? ` (failed: ${failed.join(", ")})` : ""}.` : "No provider has a key and access yet.",
      notes.length ? `Skipped ${notes.join("; ")}.` : "",
    ].filter(Boolean).join(" ");
  } catch (e) {
    refreshNotice = String((e as Error).message);
  }
  await render();
}

/** Curated models grouped Current / Legacy, plus a free-text id. A discovered server list becomes a dropdown. */
function modelPicker(providerId: string, cfg: ProviderConfig, discovered: string[] = []): HTMLElement {
  const setModel = (model: string) => save((s) => (s.providers[providerId] = { ...(s.providers[providerId] ?? cfg), model }));
  const text = h("input", { value: cfg.model, size: 20, placeholder: "model id", onchange: (e) => setModel((e.target as HTMLInputElement).value.trim()) });
  const models = providerModels(providerId);
  if (!models.length) {
    if (!discovered.length) return text;
    const names = cfg.model && !discovered.includes(cfg.model) ? [cfg.model, ...discovered] : discovered;
    return h("select", {
      style: "max-width:420px",
      onchange: (e) => setModel((e.target as HTMLSelectElement).value),
    }, ...names.map((n) => h("option", { value: n, selected: n === cfg.model }, n)));
  }
  const known = models.some((m) => m.id === cfg.model);
  text.hidden = known;
  const group = (label: string, list: CloudModel[]) =>
    h("optgroup", { label }, ...list.map((m) => h("option", { value: m.id, selected: m.id === cfg.model }, cloudModelLabel(m))));
  const sel = h("select", {
    style: "max-width:280px",
    onchange: async (e) => {
      const value = (e.target as HTMLSelectElement).value;
      if (value === CUSTOM_MODEL) {
        text.hidden = false;
        text.focus();
        return;
      }
      await setModel(value);
      render();
    },
  },
    group("Current", models.filter((m) => !m.legacy && !m.discovered)),
    group("Legacy", models.filter((m) => m.legacy)),
    ...(models.some((m) => m.discovered) ? [group("More from the provider's list", models.filter((m) => m.discovered))] : []),
    h("option", { value: CUSTOM_MODEL, selected: !known }, "Custom model ID…"));
  return h("div", { class: "stack" }, sel, text);
}

function modelTable(providerId: string, name: string, cfg: ProviderConfig | undefined): HTMLElement {
  const models = providerModels(providerId);
  const list = modelLists[providerId];
  const extra = models.filter((m) => m.discovered).length;
  const tag = (m: CloudModel) =>
    m.legacy ? " (legacy)" : m.discovered ? " (from provider's list)" : m.offered === false ? " (not in provider's list)" : "";
  const rows = models.map((m) => h("tr", {},
    h("td", {}, m.id === cfg?.model ? h("strong", {}, m.name) : m.name, tag(m) ? h("span", { class: "muted" }, tag(m)) : null, h("div", {}, h("code", {}, m.id))),
    h("td", {}, cloudIoLabel(m)),
    h("td", {}, fmtTokens(m.contextWindow), m.maxOutput ? h("div", { class: "small muted" }, `${fmtTokens(m.maxOutput)} out`) : null),
    h("td", {}, m.reasoning ?? "—"),
    h("td", {}, m.tools),
    h("td", { style: "white-space:nowrap" }, m.discovered && !m.price ? "—" : priceLabel(m)),
    h("td", { class: "small muted" }, m.discovered ? (m.price ? "list price from the provider" : "not in the curated list: limits and price unknown") : priceNotes(m)),
  ));
  const fetched = !list
    ? "provider's list not fetched yet"
    : [list.okAt ? `provider's list fetched ${ago(list.okAt)}${extra ? `, ${extra} more` : ""}` : "", list.error ? `last fetch failed: ${list.error}` : ""].filter(Boolean).join(" · ");
  return h("details", { open: !!cfg?.enabled, style: "margin-top:8px" },
    h("summary", {}, `${name} — ${rows.length} models `, h("span", { class: `small ${list?.error ? "warn" : "muted"}` }, `(${fetched})`)),
    h("div", { class: "table-wrap" }, h("table", {},
      h("thead", {}, h("tr", {}, ...["Model", "Input → output", "Context", "Reasoning", "Tools", "$ in / out", "Notes"].map((t) => h("th", {}, t)))),
      h("tbody", {}, ...rows))));
}

const MAGIC_DNS_ADVICE = "This is a Tailscale MagicDNS name (.ts.net). Ollama rejects requests addressed that way (HTTP 403), so use the machine's Tailscale IP instead (run `tailscale ip -4` on it), e.g. http://100.x.y.z:11434.";

/** True for a Tailscale MagicDNS host such as `machine.tailnet.ts.net`, typed with or without a scheme. */
function isMagicDnsHost(input: string): boolean {
  try {
    const t = input.trim();
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `http://${t}`).hostname.toLowerCase().endsWith(".ts.net");
  } catch {
    return false;
  }
}

function ollamaBlock(): HTMLElement {
  const saved = settings.ollama;
  const magicWarn = h("p", { class: "warn small", hidden: !isMagicDnsHost(saved.url) }, MAGIC_DNS_ADVICE);
  const url: HTMLInputElement = h("input", {
    value: saved.url,
    size: 42,
    placeholder: "http://100.x.y.z:11434",
    spellcheck: "false",
    oninput: () => { magicWarn.hidden = !isMagicDnsHost(url.value); },
  });
  const model = h("input", {
    value: saved.model,
    size: 28,
    placeholder: "qwen3.8-flash-next:125b-mlx",
    spellcheck: "false",
    onchange: async (e) => {
      const next = (e.target as HTMLInputElement).value.trim();
      if (!settings.ollama.url) return;
      await save((s) => {
        s.ollama = { ...s.ollama, model: next };
        if (s.providers.ollama) s.providers.ollama = { ...s.providers.ollama, model: next };
      });
      render();
    },
  });
  const names = saved.model && !saved.models.includes(saved.model) ? [saved.model, ...saved.models] : saved.models;
  const picker = names.length
    ? h("select", {
        style: "max-width:420px",
        onchange: async (e) => {
          const next = (e.target as HTMLSelectElement).value;
          model.value = next;
          await save((s) => {
            s.ollama = { ...s.ollama, model: next };
            if (s.providers.ollama) s.providers.ollama = { ...s.providers.ollama, model: next };
          });
          render();
        },
      }, ...names.map((n) => h("option", { value: n, selected: n === saved.model }, n)))
    : null;
  const msg = h("span", { class: "small muted" }, ollamaNotice);
  ollamaNotice = "";
  const connect = async () => {
    let baseUrl: string;
    try {
      baseUrl = normalizeOllamaBaseUrl(url.value);
    } catch (e) {
      return toast(msg, (e as Error).message);
    }
    if (!(await chrome.permissions.request({ origins: [hostPatternFor(baseUrl)] }))) {
      return toast(msg, "Permission not granted");
    }
    let models = saved.url === baseUrl ? saved.models : [];
    let tagError = "";
    try {
      models = await listOllamaModels(baseUrl);
    } catch (e) {
      tagError = (e as Error).message;
    }
    const typed = model.value.trim();
    const chosen = typed || models[0] || "";
    await save((s) => {
      s.ollama = { url: baseUrl, model: chosen, models };
      const prev = s.providers[OLLAMA_ID];
      s.providers[OLLAMA_ID] = {
        enabled: true,
        model: chosen,
        monthlyTokenCap: prev?.monthlyTokenCap || 2_000_000,
        monthlyTokenUnlimited: prev?.monthlyTokenUnlimited ?? true,
      };
    });
    ollamaNotice = tagError || "Connected";
    if (isMagicDnsHost(baseUrl)) ollamaNotice = `${ollamaNotice}. Use the Tailscale IP, not the .ts.net name.`;
    render();
  };
  const disconnect = async () => {
    await save((s) => {
      s.ollama = { url: "", model: "", models: [] };
      delete s.providers[OLLAMA_ID];
    });
    ollamaNotice = "";
    render();
  };
  return h("div", { id: "ollama" },
    h("p", { class: "small muted" },
      "Your own Ollama server, including one on Tailscale. For a Tailscale machine, enter its Tailscale IP (run `tailscale ip -4` on it), not its MagicDNS name. ",
      "This browser must be on that tailnet. Ollama must listen beyond localhost (OLLAMA_HOST=<that IP>:11434) and allow the extension (OLLAMA_ORIGINS=chrome-extension://*). ",
      "A site uses it only if you allow Ollama for that site. No API key."),
    magicWarn,
    h("div", { class: "row" },
      url,
      h("button", { onclick: connect }, "Connect"),
      saved.url ? h("button", { class: "danger", onclick: disconnect }, "Remove") : null,
      msg),
    h("div", { class: "row" }, h("label", {}, "Model", picker ?? model)),
  );
}

type KeyStatus = Awaited<ReturnType<typeof keystoreStatus>>;

/** Asks each reachable user-run server (Ollama, custom endpoints) for its models, and keeps the saved choices in step. */
async function discoverModels(): Promise<Map<string, string[]>> {
  const discovered = new Map<string, string[]>();
  for (const p of allProviders(settings)) {
    if (BUILTIN_PROVIDERS.some((b) => b.id === p.id) || !p.baseUrl) continue;
    if (!(await chrome.permissions.contains({ origins: [p.hostPattern] }))) continue;
    try {
      const names = await listOllamaModels(p.baseUrl);
      if (names.length) discovered.set(p.id, names);
    } catch (e) {
      if (p.id === OLLAMA_ID) ollamaNotice = (e as Error).message;
    }
  }
  const ollamaNames = discovered.get(OLLAMA_ID);
  if (settings.ollama.url && ollamaNames?.length) {
    const model = ollamaNames.includes(settings.ollama.model) ? settings.ollama.model : (settings.ollama.model || ollamaNames[0]);
    if (model !== settings.ollama.model || ollamaNames.join("\n") !== settings.ollama.models.join("\n")) {
      await save((s) => {
        s.ollama = { ...s.ollama, model, models: ollamaNames };
        if (s.providers.ollama) s.providers.ollama = { ...s.providers.ollama, model };
      });
    }
  }
  for (const [id, names] of discovered) {
    if (id === OLLAMA_ID || !names[0]) continue;
    const cfg = settings.providers[id];
    if (cfg && !cfg.model.trim()) await save((s) => { s.providers[id] = { ...cfg, model: names[0] }; });
  }
  return discovered;
}

/** One table row per provider: enable, model, API key, monthly cap. */
function providerTable(providers: ProviderDef[], ks: KeyStatus, discovered: Map<string, string[]>): HTMLElement {
  const rows = providers.map((p) => {
    const cfg = settings.providers[p.id] ?? {
      enabled: false,
      model: p.defaultModel,
      monthlyTokenCap: 2_000_000,
      monthlyTokenUnlimited: true,
    };
    const keyInput = h("input", { type: "password", placeholder: ks.providers.includes(p.id) ? "•••••••• (saved)" : "API key", size: 22, autocomplete: "off" });
    const msg = h("span", { class: "small muted" });
    const builtin = BUILTIN_PROVIDERS.some((b) => b.id === p.id);
    const remove = builtin ? null : h("button", {
      class: "danger",
      onclick: async () => { await save((s) => { s.customProviders = s.customProviders.filter((c) => c.id !== p.id); delete s.providers[p.id]; }); await deleteKey(p.id); render(); },
    }, "Remove");
    // Cap 0 (older custom/Ollama defaults) and the unlimited flag both mean no monthly limit.
    const uncapped = !!cfg.monthlyTokenUnlimited || !cfg.monthlyTokenCap;
    const cap = h("input", {
      type: "number", min: 0, step: 100000, value: cfg.monthlyTokenCap || 2_000_000,
      disabled: uncapped,
      onchange: (e) => {
        const n = Number((e.target as HTMLInputElement).value);
        if (!Number.isFinite(n) || n < 0) return;
        return save((s) => (s.providers[p.id] = { ...cfg, monthlyTokenCap: n, monthlyTokenUnlimited: false }));
      },
    });
    const unlimited = h("label", { class: "small" }, h("input", {
      type: "checkbox",
      checked: uncapped,
      onchange: (e) => {
        const on = (e.target as HTMLInputElement).checked;
        cap.disabled = on;
        return save((s) => (s.providers[p.id] = {
          ...cfg,
          monthlyTokenUnlimited: on,
          monthlyTokenCap: cfg.monthlyTokenCap || 2_000_000,
        }));
      },
    }), "Unlimited");
    return h("tr", {},
      h("td", {}, h("strong", {}, p.name), h("div", { class: "small muted" }, p.baseUrl), remove),
      h("td", {}, h("input", {
        type: "checkbox", checked: cfg.enabled,
        onchange: async (e) => {
          const box = e.target as HTMLInputElement;
          if (box.checked && !(await chrome.permissions.request({ origins: [p.hostPattern] }))) {
            box.checked = false;
            return;
          }
          await save((s) => (s.providers[p.id] = { ...cfg, enabled: box.checked }));
          if (box.checked && builtin && ks.providers.includes(p.id) && !modelLists[p.id]?.okAt) void refreshModelLists([p.id]);
        },
      })),
      h("td", {}, modelPicker(p.id, cfg, discovered.get(p.id) ?? [])),
      h("td", {}, h("div", { class: "row" }, keyInput,
        h("button", {
          disabled: !ks.unlocked,
          onclick: async () => {
            if (!keyInput.value) return;
            await setKey(p.id, keyInput.value.trim());
            keyInput.value = "";
            toast(msg, "Saved");
            await render();
            // A new key may see different models; a provider without permission yet is skipped.
            if (builtin) void refreshModelLists([p.id]);
          },
        }, "Save"),
        ks.providers.includes(p.id) ? h("button", { class: "danger", onclick: async () => { await deleteKey(p.id); render(); } }, "Delete") : null,
        msg)),
      h("td", {}, h("div", { class: "row" }, cap, unlimited)),
    );
  });
  return h("div", { class: "table-wrap" }, h("table", {},
    h("thead", {}, h("tr", {}, ...["Provider", "Enabled", "Model", "API key", "Monthly token cap"].map((t) => h("th", {}, t)))),
    h("tbody", {}, ...rows)));
}

/** Fetches what each provider with a key offers now; also done at browser start. */
function refreshRow(): HTMLElement {
  const msg = h("span", { class: "small" }, refreshNotice);
  refreshNotice = "";
  const button = h("button", {
    onclick: async () => {
      button.disabled = true;
      msg.textContent = "Asking the providers…";
      await refreshModelLists();
    },
  }, "Refresh model lists");
  return h("div", { class: "row" }, button, msg,
    h("span", { class: "small muted" }, "Asks each provider with a saved key for the models it offers. Runs on its own when the browser starts."));
}

function cloudPanel(ks: KeyStatus, discovered: Map<string, string[]>): HTMLElement {
  return h("div", { id: "cloud" },
    h("p", { class: "small muted" }, "Your own API keys, stored only in this browser and never shared with websites. A site uses a cloud provider only if you allow it for that site."),
    providerTable(BUILTIN_PROVIDERS, ks, discovered),
    h("h2", { style: "margin-top:16px" }, "Models"),
    refreshRow(),
    h("p", { class: "small muted" },
      `List prices in USD per million input / output tokens, standard tier, as of ${PRICES_AS_OF}; check the provider's pricing page before relying on them. `,
      "Tools: native uses the provider's tool calling; prompted describes tools in the prompt (OpenAI's newest models can't call tools over Chat Completions). ",
      "Reasoning: hybrid models can skip thinking, the others always think. Any other model id can be entered under Custom."),
    ...BUILTIN_PROVIDERS.map((p) => modelTable(p.id, p.name, settings.providers[p.id])),
  );
}

function customPanel(ks: KeyStatus, discovered: Map<string, string[]>): HTMLElement {
  const name = h("input", { placeholder: "LM Studio", size: 12 });
  const url = h("input", { placeholder: "http://localhost:11434/v1", size: 28 });
  const model = h("input", { placeholder: "llama3.2", size: 14 });
  const msg = h("span", { class: "small muted" });
  const addCustom = async () => {
    try {
      const id = `custom-${Date.now().toString(36)}`;
      const def = customProvider(id, name.value.trim() || "Custom", url.value.trim(), model.value.trim());
      // Host permission is requested at the moment the user adds the endpoint.
      if (!(await chrome.permissions.request({ origins: [def.hostPattern] }))) return toast(msg, "Permission not granted");
      await save((s) => {
        s.customProviders.push(def);
        s.providers[id] = { enabled: true, model: def.defaultModel, monthlyTokenCap: 2_000_000, monthlyTokenUnlimited: true };
      });
      render();
    } catch (e) {
      toast(msg, String((e as Error).message));
    }
  };

  const custom = settings.customProviders;
  return h("div", { id: "custom" },
    h("p", { class: "small muted" },
      "Any server that speaks the OpenAI chat API, such as LM Studio, llama.cpp, vLLM, Groq or Mistral. The key is optional for servers on your own machine. ",
      "A site uses an endpoint only if you allow it for that site."),
    custom.length ? providerTable(custom, ks, discovered) : h("p", { class: "muted" }, "No custom endpoints yet."),
    h("h2", { style: "margin-top:16px" }, "Add an OpenAI-compatible endpoint"),
    h("div", { class: "row" }, name, url, model, h("button", { onclick: addCustom }, "Add"), msg),
  );
}

// ---- Local agents ---------------------------------------------------------------

/** Agent CLIs on this computer, through the native helper: never offered to websites. */
async function agentsPanel(ks: BackendFacts["keystore"]): Promise<HTMLElement> {
  const agents = await getAgentFacts(settings.agents.enabled);
  const facts: BackendFacts = { settings, keystore: ks, permitted: [], modelLists, localIds: [], agents };
  const helper = agents.on ? agents.status?.helper : undefined;
  return h("div", { id: "agents" },
    h("p", { class: "small muted" },
      "Agent programs installed on this computer. As plain models they answer in Chat and Build; Antigravity, Codex, Claude Code and Grok CLI also have a chat of their own, under Agent in Chat and in an app's chat in Build, where they use the extension's tools. Their own file, shell and web tools are always off. ",
      "They run through a small helper program you install. Websites and page blocks can never use them. ",
      "Your conversation goes to the agent's provider, with your account there or the API key you gave the helper. ",
      "An account's own limits and data settings apply. Some providers restrict using a consumer subscription or Google sign-in through another app; API keys are meant for that. ",
      "Antigravity's terms allow a chat interface around it but not using it as a plain model, so it has only the chat; an account that breaks a provider's terms can be suspended, so check the ones that apply to yours."),
    ...[...AGENTS, ...CHAT_AGENTS.filter((c) => !AGENTS.some((a) => a.id === c.id))].map((a) => {
      const chatOnly = !AGENTS.some((x) => x.id === a.id);
      const status = chatOnly ? chatAgentStatus(a.id, agents) : backendStatus(a.id, facts);
      const note = h("span", { class: "small pg-note", role: "status" });
      const info = agents.status?.agents.find((x) => x.id === a.id);
      return h("div", { class: "card stack", "data-agent": a.id },
        h("div", { class: "row" }, h("strong", {}, a.name), chatOnly ? h("span", { class: "small muted" }, "own chat only") : null, info?.version && agents.on ? h("span", { class: "small muted" }, info.version) : null,
          h("span", { class: `small ${status === "ok" ? "ok-text" : "warn-text"}` }, status === "ok" ? "✓ Ready" : statusText(a.id, status, facts))),
        h("div", { class: "row" }, ...setupControls(a.id, status, settings, note, render), note));
    }),
    agents.on
      ? h("div", { class: "row", style: "margin-top:10px" },
          helper ? h("span", { class: "small muted" }, `Helper ${helper} · checked ${ago(agents.status!.time)}`) : null,
          helper ? h("button", { type: "button", onclick: async () => { await send({ type: "agents:check" }); render(); } }, "Check all") : null,
          h("button", { type: "button", onclick: async () => {
            await save((s) => (s.agents = { enabled: false }));
            await send({ type: "agents:check" });
            render();
          } }, "Turn off"))
      : null,
  );
}

// ---- Backends (tabs) ------------------------------------------------------------

const BACKEND_TABS = [
  { id: "local", label: "Local model" },
  { id: "ollama", label: "Ollama" },
  { id: "cloud", label: "Cloud providers" },
  { id: "custom", label: "Custom endpoints" },
  { id: "agents", label: "Local agents" },
] as const;
type BackendTab = (typeof BACKEND_TABS)[number]["id"];

const TAB_KEY = "options-backend-tab";
const isTab = (v: unknown): v is BackendTab => BACKEND_TABS.some((t) => t.id === v);
let backendTab: BackendTab = (() => {
  const saved = sessionStorage.getItem(TAB_KEY);
  return isTab(saved) ? saved : "local";
})();

async function backendsSection(): Promise<HTMLElement> {
  const ks = await keystoreStatus();
  const discovered = await discoverModels();
  const panels: Record<BackendTab, HTMLElement> = {
    local: await localSection(),
    ollama: ollamaBlock(),
    cloud: cloudPanel(ks, discovered),
    custom: customPanel(ks, discovered),
    agents: await agentsPanel(ks),
  };

  const buttons = new Map<BackendTab, HTMLElement>();
  const show = (id: BackendTab) => {
    backendTab = id;
    sessionStorage.setItem(TAB_KEY, id);
    for (const [tab, panel] of Object.entries(panels) as Array<[BackendTab, HTMLElement]>) {
      panel.hidden = tab !== id;
      const btn = buttons.get(tab)!;
      btn.setAttribute("aria-selected", String(tab === id));
      btn.tabIndex = tab === id ? 0 : -1;
    }
  };
  const tabs = h("div", { class: "tabs", role: "tablist", "aria-label": "Backends" },
    ...BACKEND_TABS.map((t) => {
      const btn = h("button", {
        type: "button", role: "tab", id: `tab-${t.id}`, "aria-controls": t.id,
        onclick: () => show(t.id),
        onkeydown: (ev: Event) => {
          const e = ev as KeyboardEvent;
          const dir = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
          if (!dir) return;
          const i = BACKEND_TABS.findIndex((x) => x.id === t.id);
          const next = BACKEND_TABS[(i + dir + BACKEND_TABS.length) % BACKEND_TABS.length]!.id;
          show(next);
          buttons.get(next)!.focus();
        },
      }, t.label);
      buttons.set(t.id, btn);
      return btn;
    }));
  for (const [tab, panel] of Object.entries(panels) as Array<[BackendTab, HTMLElement]>) {
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("aria-labelledby", `tab-${tab}`);
    panel.classList.add("tab-panel");
  }
  show(backendTab);

  return section("backends", "Backends",
    h("p", { class: "small muted" }, "Where answers come from. A site can use a backend only after you allow it under Sites."),
    tabs,
    ...Object.values(panels),
    await lockPanel(ks),
  );
}

// ---- Tools (tabs): the extension's built-in tools, and imported modules -----------

const TOOL_TABS = [
  { id: "builtin", label: "Built-in tools" },
  { id: "modules", label: "Modules" },
] as const;
type ToolTab = (typeof TOOL_TABS)[number]["id"];

const TOOL_TAB_KEY = "options-tool-tab";
let toolTab: ToolTab = (() => {
  // options.html#modules (the workflow canvas links here) opens the Modules tab.
  if (location.hash === "#modules") return "modules";
  const saved = sessionStorage.getItem(TOOL_TAB_KEY);
  return saved === "builtin" || saved === "modules" ? saved : "builtin";
})();

async function toolsSection(): Promise<HTMLElement> {
  const panels: Record<ToolTab, HTMLElement> = {
    builtin: await builtinToolsPanel(),
    // Built once and kept: it refreshes itself, and keeps open tool editors across re-renders.
    modules: h("div", {}, moduleBankView()),
  };
  const buttons = new Map<ToolTab, HTMLElement>();
  const show = (id: ToolTab) => {
    toolTab = id;
    sessionStorage.setItem(TOOL_TAB_KEY, id);
    for (const [tab, panel] of Object.entries(panels) as Array<[ToolTab, HTMLElement]>) {
      panel.hidden = tab !== id;
      const btn = buttons.get(tab)!;
      btn.setAttribute("aria-selected", String(tab === id));
      btn.tabIndex = tab === id ? 0 : -1;
    }
  };
  const tabs = h("div", { class: "tabs", role: "tablist", "aria-label": "Tools" },
    ...TOOL_TABS.map((t) => {
      const btn = h("button", {
        type: "button", role: "tab", id: `tab-tools-${t.id}`, "aria-controls": `tools-${t.id}`,
        onclick: () => show(t.id),
        onkeydown: (ev: Event) => {
          const e = ev as KeyboardEvent;
          if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
          const next = t.id === "builtin" ? "modules" : "builtin";
          show(next);
          buttons.get(next)!.focus();
        },
      }, t.label);
      buttons.set(t.id, btn);
      return btn;
    }));
  for (const [tab, panel] of Object.entries(panels) as Array<[ToolTab, HTMLElement]>) {
    panel.id = `tools-${tab}`;
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("aria-labelledby", `tab-tools-${tab}`);
    panel.classList.add("tab-panel");
  }
  show(toolTab);
  return section("tools", "Tools",
    h("p", { class: "small muted" },
      "Built-in tools come with the extension (browser automation, web search, your own playground tools). Modules are libraries you import (three.js, PDF.js, Chart.js…) with the tools they bring."),
    tabs,
    ...Object.values(panels),
  );
}

// ---- Built-in tools --------------------------------------------------------------

const TAVILY = "https://api.tavily.com/*";
const GOOGLE = "https://www.google.com/*";

async function builtinToolsPanel(): Promise<HTMLElement> {
  const ks = await keystoreStatus();
  const saved = ks.providers.includes("tavily");
  const granted = await chrome.permissions.contains({ origins: [TAVILY] });
  const keyInput = h("input", { type: "password", placeholder: saved ? "•••••••• (saved)" : "Tavily API key", size: 26, autocomplete: "off" });
  const msg = h("span", { class: "small muted" });
  const googleGranted = await chrome.permissions.contains({ origins: [GOOGLE] });
  const googleMsg = h("span", { class: "small muted" }, googleGranted ? "Granted" : "");
  const imagesGranted = await chrome.permissions.contains({ origins: ["<all_urls>"] });
  const imagesMsg = h("span", { class: "small muted" }, imagesGranted ? "Granted" : "");
  return h("div", { class: "stack" },
    h("p", { class: "small muted" },
      "The playground and apps can give models the extension's own tools: browser automation, web search, and tools you write. Turn them on in the playground's Tools panel. ",
      "These tools are never available to websites, except web search for sites where you tick \u201cAllow web search\u201d under Sites."),
    h("h2", { style: "margin-top:12px" }, "Web search (Tavily)"),
    h("p", { class: "small muted" }, "The web_search tool uses your Tavily key. It's stored with your other keys and sent only to api.tavily.com."),
    h("div", { class: "row" }, keyInput,
      h("button", { disabled: !ks.unlocked, onclick: async () => {
        if (!keyInput.value) return;
        // Ask for api.tavily.com while handling this click.
        if (!granted && !(await chrome.permissions.request({ origins: [TAVILY] }))) return toast(msg, "Permission for api.tavily.com not granted");
        await setKey("tavily", keyInput.value.trim());
        keyInput.value = "";
        toast(msg, "Saved");
        render();
      } }, "Save"),
      saved ? h("button", { class: "danger", onclick: async () => { await deleteKey("tavily"); render(); } }, "Delete") : null,
      msg),
    saved && !granted ? h("p", { class: "small warn-text" }, "Saved, but access to api.tavily.com isn't granted yet; save the key again to grant it.") : null,
    h("h2", { style: "margin-top:12px" }, "Google search fallback"),
    h("p", { class: "small muted" },
      "When there's no Tavily key, or Tavily is out of credits or rejects the key, web search opens a Google results page in a minimized window, ",
      "reads the results and closes it. This needs access to www.google.com."),
    h("div", { class: "row" },
      googleGranted
        ? h("button", { onclick: async () => { await chrome.permissions.remove({ origins: [GOOGLE] }); render(); } }, "Remove access")
        : h("button", { onclick: async () => {
            // Ask for www.google.com while handling this click.
            if (!(await chrome.permissions.request({ origins: [GOOGLE] }))) return toast(googleMsg, "Not granted");
            render();
          } }, "Grant access to google.com"),
      googleMsg),
    h("h2", { style: "margin-top:12px" }, "Images for sites"),
    h("p", { class: "small muted" },
      "Sites with web search on can download the images their searches found (localLLM.fetchImage), e.g. to keep them in a saved lesson. ",
      "Without access to all sites, only image hosts that allow cross-site downloads work. The same access lets the playground show images."),
    h("div", { class: "row" },
      imagesGranted
        ? null
        : h("button", { onclick: async () => {
            if (!(await chrome.permissions.request({ origins: ["<all_urls>"] }))) return toast(imagesMsg, "Not granted");
            render();
          } }, "Grant access to all sites"),
      imagesMsg),
  );
}

async function lockPanel(ks: Awaited<ReturnType<typeof keystoreStatus>>): Promise<HTMLElement> {
  const pass = h("input", { type: "password", placeholder: "Passphrase", autocomplete: "new-password" });
  const msg = h("span", { class: "small muted" });
  const act = (fn: (p: string) => Promise<unknown>) => async () => {
    if (!pass.value) return toast(msg, "Enter a passphrase");
    const ok = await fn(pass.value);
    if (ok === false) return toast(msg, "Wrong passphrase");
    render();
  };
  const state = !ks.locked ? "Keys are stored unencrypted in extension storage." : ks.unlocked ? "Keys are encrypted; unlocked for this browser session." : "Keys are encrypted and locked. Cloud backends are unavailable until you unlock.";
  return h("div", { style: "margin-top:16px" },
    h("h2", {}, "Passphrase lock"),
    h("p", { class: "small muted" }, state),
    h("div", { class: "row" }, pass,
      !ks.locked ? h("button", { onclick: act(enableLock) }, "Enable lock") : null,
      ks.locked && !ks.unlocked ? h("button", { class: "primary", onclick: act(unlock) }, "Unlock") : null,
      ks.locked && ks.unlocked ? h("button", { onclick: async () => { await lock(); render(); } }, "Lock now") : null,
      ks.locked ? h("button", { onclick: act(disableLock) }, "Remove lock") : null,
      msg),
  );
}

// ---- Limits -------------------------------------------------------------------

function limitsSection(): HTMLElement {
  const num = (label: string, value: number, set: (s: Settings, v: number) => void) =>
    h("label", {}, label, h("input", { type: "number", min: 1, value, onchange: (e) => save((s) => set(s, Number((e.target as HTMLInputElement).value))) }));
  const capped = (label: string, value: number, unlimited: boolean, title: string, setValue: (s: Settings, v: number) => void, setUnlimited: (s: Settings, on: boolean) => void) => {
    const input = h("input", {
      type: "number",
      min: 1,
      value,
      disabled: unlimited,
      onchange: (e) => save((s) => setValue(s, Number((e.target as HTMLInputElement).value))),
    });
    const box = h("label", { class: "small", title }, h("input", {
      type: "checkbox",
      checked: unlimited,
      onchange: (e) => {
        const on = (e.target as HTMLInputElement).checked;
        input.disabled = on;
        return save((s) => setUnlimited(s, on));
      },
    }), "Unlimited");
    return [h("label", {}, `${label} `, input), box] as const;
  };
  return section("limits", "Limits and compatibility",
    h("div", { class: "row" },
      num("Concurrent sessions per site", settings.limits.maxSessions, (s, v) => (s.limits.maxSessions = v)),
      num("Tokens per minute per site", settings.limits.tokensPerMinute, (s, v) => (s.limits.tokensPerMinute = v)),
      h("label", { title: "Rounds of tool calls the model may make while answering one message, on every backend" }, "Tool rounds per message ",
        h("input", {
          type: "number",
          min: 1,
          max: MAX_TOOL_ROUNDS,
          value: toolRoundLimit(settings.limits),
          onchange: (e) => {
            const input = e.target as HTMLInputElement;
            const v = toolRoundLimit({ maxToolRounds: Number(input.value) });
            input.value = String(v);
            return save((s) => (s.limits.maxToolRounds = v));
          },
        })),
      ...capped(
        "Local model max context tokens",
        settings.limits.maxContext,
        !!settings.limits.maxContextUnlimited,
        "Use each model's own context window",
        (s, v) => (s.limits.maxContext = v),
        (s, on) => (s.limits.maxContextUnlimited = on),
      ),
      ...capped(
        "Local model max output tokens",
        settings.limits.maxOutputTokens,
        !!settings.limits.maxOutputUnlimited,
        "Let a reply use whatever context is still free",
        (s, v) => (s.limits.maxOutputTokens = v),
        (s, on) => (s.limits.maxOutputUnlimited = on),
      )),
    h("p", { class: "small muted" }, "The token limits apply to local models only. Cloud API calls use each model's own context window and output limit."),
    h("p", { class: "small muted" }, `Tool rounds: the model is told how many it has left during the last three. At the limit, the playground and app chats ask whether to continue; websites get the model's answer without more tool calls. 1 to ${MAX_TOOL_ROUNDS}.`),
    h("div", { class: "row", style: "margin-top:12px" }, h("label", {}, h("input", {
      type: "checkbox", checked: settings.overrideNative,
      onchange: (e) => save((s) => (s.overrideNative = (e.target as HTMLInputElement).checked)),
    }), "Override Chrome's native LanguageModel on enabled sites")),
    h("p", { class: "small muted" }, "Off by default: if the browser already provides LanguageModel, the extension leaves it alone. Changes apply after reloading the site."),
  );
}

// ---- Usage log --------------------------------------------------------------

async function usageSection(): Promise<HTMLElement> {
  const usage = (await getUsage()).slice().reverse();
  const rows = usage.slice(0, 200).map((e) => h("tr", {},
    h("td", {}, fmtTime(e.time)),
    h("td", {}, h("code", {}, e.origin)),
    h("td", {}, e.backend),
    h("td", {}, String(e.inputTokens)),
    h("td", {}, String(e.outputTokens)),
    h("td", {}, e.backend === "local" ? "—" : `$${estimateCost(e).toFixed(4)}`),
  ));
  const totalCost = usage.reduce((s, e) => s + estimateCost(e), 0);
  return section("usage", "Usage log",
    h("p", { class: "small muted" }, `Origin, time and token counts only — prompt text is never logged. Estimated cloud spend in log: $${totalCost.toFixed(2)}.`),
    rows.length
      ? h("div", { class: "table-wrap" }, h("table", {}, h("thead", {}, h("tr", {}, ...["Time", "Site", "Backend", "In", "Out", "Est. cost"].map((t) => h("th", {}, t)))), h("tbody", {}, ...rows)))
      : h("p", { class: "muted" }, "No usage yet."),
    h("button", { style: "margin-top:10px", onclick: async () => { await chrome.storage.local.set({ usage: [] }); render(); } }, "Clear log"),
  );
}

// ---- Page -----------------------------------------------------------------------

async function render() {
  settings = await getSettings();
  modelLists = await getProviderModelLists();
  const parts = await Promise.all([sitesSection(), backendsSection(), toolsSection(), Promise.resolve(limitsSection()), usageSection()]);
  app.replaceChildren(
    h("header", {},
      h("h1", {}, "Chrome LLM platform"),
      h("p", { class: "muted" }, "Serves a language model to the websites you approve through the standard window.LanguageModel API."),
      h("nav", {},
        ...[["site", "This site"], ...(accountSection ? [["account", "Google account"]] : []), ["sites", "Sites"], ["backends", "Backends"], ["tools", "Tools"], ["limits", "Limits"], ["usage", "Usage"]].map(([id, t]) => h("a", { href: `#${id}` }, t)),
        h("a", { href: "playground.html", class: "panel-hide" }, "Chat →"),
        h("a", { href: "workflows.html", class: "panel-hide" }, "Build →"),
        h("a", { href: "privacy.html" }, "Privacy"))),
    siteSection,
    accountSection ?? "",
    ...parts,
  );
  if (location.hash === "#modules" && !scrolledToModules) {
    scrolledToModules = true;
    document.getElementById("tools")?.scrollIntoView();
  } else if (location.hash && location.hash !== "#modules" && !scrolledToModules) {
    scrolledToModules = true;
    document.getElementById(location.hash.slice(1))?.scrollIntoView();
  }
}

let scrolledToModules = false;

render().catch((e) => app.append(h("p", { class: "warn" }, String(e))));
