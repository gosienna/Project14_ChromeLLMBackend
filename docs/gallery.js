// The public gallery page (GitHub Pages). It lists docs/gallery/*.workflow.json and talks to the
// extension through externally_connectable: `ping` (installed? → version) and `open-workflow`
// with the address of one of these files. The extension accepts nothing else, from no other site,
// and shows its own install review before anything runs. No tracking, no external resources.

const ID = /^[a-p]{32}$/;
const PING_MS = 1500;
const statusEl = document.getElementById("ext-status");
const appsEl = document.getElementById("apps");
const idInput = document.getElementById("ext-id");
let extensionId = null;

const el = (tag, attrs = {}, ...children) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) e.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) if (c != null && c !== false) e.append(c);
  return e;
};

/** Ask one extension id whether it's there. chrome.runtime exists here only when some extension lists this page. */
function ping(id) {
  return new Promise((resolve) => {
    const rt = globalThis.chrome?.runtime;
    if (!rt?.sendMessage) return resolve(null);
    const timer = setTimeout(() => resolve(null), PING_MS);
    try {
      rt.sendMessage(id, { type: "ping" }, (res) => {
        clearTimeout(timer);
        void rt.lastError; // read it, so Chrome doesn't log an unchecked error for ids that aren't installed
        resolve(res && res.ok ? res : null);
      });
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
}

function send(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(extensionId, msg, (res) => {
      const err = chrome.runtime.lastError;
      resolve(res ?? { ok: false, error: err?.message ?? "No answer from the extension" });
    });
  });
}

function setConnected(id, version) {
  extensionId = id;
  statusEl.textContent = `Installed ✓ (version ${version})`;
  statusEl.className = "status ok";
  document.getElementById("install-body").hidden = true;
  document.getElementById("apps-hint").textContent = "Open in extension adds an app: the extension shows what it uses, and you choose whether to install it.";
  renderApps();
}

async function detect() {
  const ids = await fetch("gallery/extension-ids.json").then((r) => r.json()).catch(() => ({}));
  if (ids.store && ID.test(ids.store)) {
    const link = document.getElementById("store-link");
    link.href = `https://chromewebstore.google.com/detail/${ids.store}`;
    link.hidden = false;
    document.getElementById("release-link").className = "button";
    document.getElementById("unpacked-steps").hidden = true;
  }
  const fromUrl = new URLSearchParams(location.search).get("ext");
  const candidates = [fromUrl, localStorage.getItem("extensionId"), ids.store, ids.unpacked].filter((id, i, all) => id && ID.test(id) && all.indexOf(id) === i);
  for (const id of candidates) {
    const res = await ping(id);
    if (res) return setConnected(id, res.version);
  }
  statusEl.textContent = "Not detected";
  statusEl.className = "status";
}

document.getElementById("ext-connect").addEventListener("click", async () => {
  const id = idInput.value.trim().toLowerCase();
  if (!ID.test(id)) {
    statusEl.textContent = "That isn't an extension ID (32 letters a–p)";
    return;
  }
  const res = await ping(id);
  if (!res) {
    statusEl.textContent = "No answer from that ID: is the extension installed and up to date?";
    return;
  }
  localStorage.setItem("extensionId", id);
  setConnected(id, res.version);
});

let apps = [];

function renderApps() {
  if (!apps.length) return;
  appsEl.replaceChildren(...apps.map((a) => {
    const note = el("p", { class: "note", role: "status" });
    const say = (text, err = false) => { note.textContent = text; note.className = err ? "note err" : "note"; };
    const open = extensionId
      ? el("button", { class: "button primary", type: "button", onclick: async (e) => {
          const btn = e.currentTarget; // null once the handler awaits
          btn.disabled = true;
          const res = await send({ type: "open-workflow", url: a.url });
          btn.disabled = false;
          say(res.ok ? "Opened in the extension: review it there." : `The extension said: ${res.error}`, !res.ok);
        } }, "Open in extension")
      : null;
    const copy = el("button", { class: "button", type: "button", onclick: async () => {
      try {
        await navigator.clipboard.writeText(a.url);
        say("Link copied. Paste it into My apps → Add an app.");
      } catch {
        say(a.url);
      }
    } }, "Copy link");
    const uses = [a.requires?.backends?.length ? `models: ${a.requires.backends.join(", ")}` : "your model", a.requires?.tools?.length ? `tools: ${a.requires.tools.join(", ")}` : null].filter(Boolean).join(" · ");
    return el("article", { class: "card app", "data-file": a.file },
      el("div", { class: "app-head" }, el("div", { class: "icon", "aria-hidden": "true" }, a.icon), el("h3", {}, a.name)),
      el("p", { class: "muted small" }, a.description),
      el("p", { class: "small muted" }, `Uses ${uses}`),
      el("div", { class: "row" }, open, copy, el("a", { href: a.url, download: a.file, class: "small" }, "Download")),
      note);
  }));
}

async function loadApps() {
  try {
    const index = await fetch("gallery/index.json").then((r) => r.json());
    apps = (await Promise.all(index.workflows.map(async (file) => {
      const url = new URL(`gallery/${file}`, location.href).href;
      const f = await fetch(url).then((r) => r.json());
      const w = f.workflow ?? {};
      return { file, url, name: String(w.name ?? file), description: String(w.description ?? ""), icon: String(w.app?.icon ?? (w.name ?? "?").slice(0, 1)), requires: f.requires };
    }))).filter(Boolean);
    renderApps();
  } catch (e) {
    appsEl.replaceChildren(el("p", { class: "note err" }, `The gallery couldn't load: ${e.message ?? e}`));
  }
}

await loadApps();
await detect();
