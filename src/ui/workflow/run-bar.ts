// Running and testing from the Chat tab: buttons beside its Model | Agent switch (run / restart /
// stop the selected block, run the app, the log), then what needs the user's eyes (Allow scripts,
// "Ask first" prompts, errors, which can be put in the message box for the model or agent to fix)
// and, unfolded, the auto-run switch, the tests and each block's status, output and log.

import { h } from "../dom";
import { autoRuns, blockEntry, blockLocation, blockMode, GLOBAL, hasUi, isTestName, scopeComponents, type Block, type Scope, type Workflow } from "./model";
import type { PanelApi } from "./panel";
import { toolsUsed } from "./portable";
import type { TestReport } from "./testing";

interface Tests {
  scope: Scope;
  report?: TestReport;
  error?: string;
}

const LOG_LINES = 40;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

function testFailures(t: Tests): string {
  const failed = t.report?.results.filter((r) => r.status !== "pass") ?? [];
  return ["The app's tests fail. Please fix the app (or the test, if the test is wrong).",
    ...(t.error ? [t.error] : []),
    ...failed.map((r) => [`${r.file}: ${r.name}`, r.error, ...(r.appErrors ?? []), ...(r.logs ?? []).slice(-10)].filter(Boolean).join("\n"))].join("\n\n");
}

export class RunBar {
  /** In the Chat tab's top row. */
  readonly buttons = h("div", { class: "row wf-run-buttons" });
  /** Under it. */
  readonly element: HTMLElement;
  /** "Ask first" prompts for tools a block calls. */
  private confirmBox = h("div", { class: "wf-confirms stack" });
  private notes = h("div", { class: "stack wf-run-notes" });
  private more = h("div", { class: "wf-run-more stack", hidden: true });
  /** The logs are unfolded. */
  open = false;
  /** The last test report, and the scope it was for. */
  private tests: Tests | null = null;
  /** Folds the user opened or closed. */
  private folds = new Map<string, boolean>();
  /** Errors the user dismissed: shown again when a block fails in another way or at another time. */
  private dismissed = "";
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private api: PanelApi, private toChat: (text: string) => void, private flash: (text: string, error?: boolean) => void) {
    this.element = h("div", { class: "wf-run-bar" }, this.notes, this.confirmBox, this.more);
  }

  /** A log line came: draw soon, not for every line. */
  logged() {
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      this.render();
    }, 100);
  }

  render() {
    const wf = this.api.wf();
    const scope = this.api.scope();
    const block = scope === GLOBAL ? undefined : wf.blocks.find((b) => b.id === scope);
    const blocks = block ? [block] : wf.blocks;
    const failing = blocks.map((b) => ({ block: b, errors: this.errors(b) })).filter((x) => x.errors.length);
    const problem = JSON.stringify(failing.map((x) => [x.block.id, x.errors, x.block.lastRun?.startedAt]));
    this.buttons.replaceChildren(...this.actions(wf, block), h("button", {
      type: "button",
      class: `small wf-run-toggle${failing.length ? " warn-text" : ""}`,
      "aria-expanded": String(this.open),
      title: "Status, output, logs and tests",
      onclick: () => {
        this.open = !this.open;
        this.render();
      },
    }, `${failing.length ? "⚠ " : ""}Log ${this.open ? "▴" : "▾"}`));
    this.notes.replaceChildren(
      wf.untrusted
        ? h("div", { class: "warn stack" },
          h("p", {}, "This app was imported. Its scripts don't run until you allow them."),
          h("p", { class: "small" }, `Tools its scripts call: ${toolsUsed(wf).join(", ") || "none"}. Read the scripts in Components first.`),
          h("button", { type: "button", class: "primary", onclick: () => this.api.allowScripts() }, "Allow scripts"))
        : "",
      failing.length && problem !== this.dismissed
        ? h("div", { class: "wf-run-problem", role: "group", "aria-label": "Errors" },
          h("pre", { class: "small warn-text wf-run-error" }, failing.map((x) => `${x.block.title}: ${x.errors.join("\n")}`).join("\n\n")),
          h("div", { class: "row" },
            h("button", { type: "button", class: "small primary", title: "Put the error and the log in the message box; you send it", onclick: () => this.toChat(this.report(failing)) }, "Ask to fix"),
            h("button", { type: "button", class: "small", onclick: () => void navigator.clipboard.writeText(this.report(failing)).then(() => this.flash("Copied."), () => this.flash("Couldn't copy.", true)) }, "Copy log"),
            h("button", { type: "button", class: "small", title: "Hide this error; it stays under Log", onclick: () => (this.dismissed = problem, this.render()) }, "Dismiss")))
        : "");
    this.more.hidden = !this.open;
    if (!this.open) return void this.more.replaceChildren();
    const at = this.more.scrollTop;
    const auto = h("input", { type: "checkbox", checked: autoRuns(wf), disabled: !!wf.untrusted, onchange: () => this.api.setAutoRun(auto.checked) });
    this.more.replaceChildren(
      ...blocks.map((b) => this.runCard(b)),
      this.testsCard(wf, scope),
      h("label", { class: "small", title: "Blocks, scripts and every tool the chat or this app's scripts call go ahead without asking, deletes and module adds included. Only for this app." },
        auto, " Auto-run: don't ask before tools in this app"),
      h("p", { class: "small muted" }, `Run app starts the live blocks, then runs the once blocks in order: each one's output (api.done, or main.js's return value) is the next one's api.input. Blocks for web pages are skipped. Live blocks keep running until stopped. ${autoRuns(wf) ? "Auto-run is on, so tools run without asking." : "Tools set to “Ask first” ask here."}`));
    this.more.scrollTop = at;
    for (const pre of this.more.querySelectorAll<HTMLElement>(".wf-run-log")) pre.scrollTop = pre.scrollHeight;
  }

  /** A block is being run again: an error dismissed before shows again if it comes back. */
  runAgain() {
    this.dismissed = "";
  }

  private actions(wf: Workflow, block: Block | undefined): Node[] {
    const { api } = this;
    const running = api.running();
    const live = api.runtime.live;
    const out: Node[] = [];
    if (block) {
      const isLive = blockMode(block) === "live";
      const frame = api.runtime.runner.get(block.id);
      const where = api.where(block.id);
      const active = !!frame?.running || !!where?.elsewhere;
      const onPage = blockLocation(wf, block) === "page";
      const off = !!wf.untrusted || !blockEntry(block) && !block.startUrl;
      if (active) {
        if (isLive) out.push(h("button", { type: "button", class: "small primary", disabled: off, title: "Stop it and start it again, with the code as it is now", onclick: () => api.runBlock(block.id) }, "Restart block"));
        out.push(h("button", { type: "button", class: "small danger", onclick: () => api.stopBlock(block.id) }, "Stop block"));
        if (hasUi(block) && !where?.elsewhere && where?.at === "panel") out.push(h("button", { type: "button", class: "small", title: "Its UI, in the App tab", onclick: () => api.showBlock(block.id) }, "Show UI"));
      } else {
        const busy = running && !isLive;
        if (onPage) out.push(h("button", { type: "button", class: "small primary", disabled: off || busy, title: "Run it here in the side panel, without a web page: api.page doesn't work, the rest does", onclick: () => api.runBlock(block.id, "panel") }, "Test here"));
        out.push(h("button", {
          type: "button", class: `small${onPage ? "" : " primary"}`, disabled: off || busy,
          title: onPage ? (block.page?.enabled ? "Start it on the matching web page you used last" : "It runs on web pages and isn't switched on yet: asks you first") : "",
          onclick: () => api.runBlock(block.id),
        }, onPage ? (block.page?.enabled ? "Start on page" : "Turn on for pages…") : isLive ? "Start block" : "Run block"));
      }
    }
    out.push(h("button", { type: "button", class: "small", disabled: running || !!wf.untrusted || !wf.blocks.length, onclick: () => api.runAll() }, "Run app"));
    if (running || live.length > (block && live.some((b) => b.id === block.id) ? 1 : 0)) out.push(h("button", { type: "button", class: "small", title: "Stop the run and every live block", onclick: () => api.stop() }, "Stop all"));
    return out;
  }

  /** What went wrong with a block: while it runs, in its last run, or when it was started. */
  private errors(block: Block): string[] {
    const frame = this.api.runtime.runner.get(block.id);
    const last = block.lastRun;
    const all = [this.api.problem(block.id), ...(frame?.errors.slice(-3) ?? []), !frame?.running && last?.status === "error" ? last.error : undefined];
    return [...new Set(all.filter((e): e is string => !!e))];
  }

  private logs(block: Block): string[] {
    const live = this.api.logs(block.id);
    return live.length ? live : (block.lastRun?.logs ?? []);
  }

  /** The errors with the end of the logs, as a message. */
  private report(failing: Array<{ block: Block; errors: string[] }>): string {
    return failing.map(({ block, errors }) => {
      const logs = this.logs(block).slice(-LOG_LINES).map((l) => clip(l, 500));
      return [`The block ${JSON.stringify(block.title)} fails when I run it. Please find out why and fix it.`, `Error:\n${clip(errors.join("\n"), 4000)}`, ...(logs.length ? [`Log:\n${logs.join("\n")}`] : [])].join("\n\n");
    }).join("\n\n");
  }

  private fold(key: string, open: boolean, label: string, ...body: Node[]) {
    return h("details", { open: this.folds.get(key) ?? open, ontoggle: (e: Event) => this.folds.set(key, (e.currentTarget as HTMLDetailsElement).open) }, h("summary", { class: "small" }, label), ...body);
  }

  showTests(scope: Scope, result: { report?: TestReport; error?: string }) {
    this.tests = { scope, ...result };
    this.render();
  }

  private testsCard(wf: Workflow, scope: Scope) {
    const scopes = scope === GLOBAL ? [GLOBAL, ...wf.blocks.map((s) => s.id)] : [scope];
    const count = scopes.reduce((n, s) => n + scopeComponents(wf, s).filter((c) => c.kind === "script" && isTestName(c.name)).length, 0);
    const testing = this.api.testing();
    const run = h("button", {
      type: "button",
      disabled: testing || !count || !!wf.untrusted,
      title: count ? "Run the *.test.js files here. Calls to the LLM, tools and tabs are faked, and writes are thrown away, unless a test asks for real ones." : "No test files here: tests are script components named *.test.js",
      onclick: () => {
        this.tests = { scope };
        this.render();
        void this.api.runTests(scope).then(
          (report) => this.showTests(scope, { report }),
          (e: Error) => this.showTests(scope, { error: e.message }),
        );
      },
    }, testing ? "Testing…" : `Run tests (${count})`);
    const t = this.tests && this.tests.scope === scope ? this.tests : null;
    const report = t?.report;
    return h("section", { class: "card wf-tests stack" },
      h("div", { class: "row" }, h("strong", {}, "Tests"), h("span", { class: "pg-spacer" }),
        report ? h("span", { class: `small wf-status wf-status-${report.failed ? "error" : "ok"}` }, `${report.passed}/${report.total} passed`) : "",
        report?.failed || t?.error ? h("button", { type: "button", title: "Put the failures in the message box", onclick: () => this.toChat(testFailures(t!)) }, "Ask to fix") : "",
        run),
      t?.error ? h("pre", { class: "small warn-text wf-run-error" }, t.error) : "",
      report
        ? h("ul", { class: "wf-test-list" }, ...report.results.map((r) =>
          h("li", { class: `wf-test wf-test-${r.status}` },
            h("span", { class: "small" }, `${r.status === "pass" ? "✓" : "✗"} `, h("code", {}, r.file), ` ${r.name}`, h("span", { class: "muted" }, ` · ${r.ms} ms`)),
            r.error ? h("pre", { class: "small warn-text wf-run-error" }, r.error) : "",
            r.appErrors?.length ? h("pre", { class: "small warn-text wf-run-error" }, r.appErrors.join("\n")) : "",
            r.logs?.length ? h("details", {}, h("summary", { class: "small" }, `Log (${r.logs.length})`), h("pre", { class: "wf-output" }, r.logs.join("\n"))) : "")))
        : !t && count ? h("p", { class: "small muted" }, `${count} test file${count === 1 ? "" : "s"}. The chat runs them with run_tests.`) : "");
  }

  /** `who`: a block title, or { subject } for other callers (tests). */
  confirmTool(name: string, args: Record<string, unknown>, who: string | { subject: string }): Promise<boolean> {
    return new Promise((resolve) => {
      const box = h("div", { class: "warn stack" },
        h("p", { class: "small" }, typeof who === "string" ? `Block “${who}” wants to run ` : `${who.subject} `, h("code", {}, name)),
        h("pre", { class: "pg-tool-args" }, JSON.stringify(args, null, 2)),
        h("div", { class: "row" },
          h("button", { type: "button", class: "primary", onclick: () => answer(true) }, "Run"),
          h("button", { type: "button", onclick: () => answer(false) }, "Deny")));
      const answer = (ok: boolean) => {
        box.remove();
        resolve(ok);
      };
      this.confirmBox.append(box);
    });
  }

  private runCard(block: Block) {
    const r = block.lastRun;
    const running = this.api.runtime.runner.get(block.id);
    const live = this.api.logs(block.id);
    const logs = live.length ? live : (r?.logs ?? []);
    let output = "";
    try {
      output = r?.output === undefined ? "" : JSON.stringify(r.output, null, 2);
    } catch {
      output = String(r?.output);
    }
    return h("section", { class: "card wf-run" },
      h("div", { class: "row" }, h("strong", {}, block.title), h("span", { class: `wf-badge wf-mode-${blockMode(block)}` }, blockMode(block)), h("span", { class: "pg-spacer" }),
        running?.running
          ? h("span", { class: `small wf-status wf-status-${running.mode === "live" ? "live" : "running"}` }, running.mode === "live" ? "live" : "running…")
          : h("span", { class: `small wf-status wf-status-${r?.status ?? "none"}` }, r ? `${r.status} · ${(r.ms / 1000).toFixed(1)} s · ${new Date(r.startedAt).toLocaleTimeString()}` : "not run")),
      ...this.errors(block).map((e) => h("pre", { class: "small warn-text wf-run-error" }, e)),
      output && output !== "null" ? this.fold(`out:${block.id}`, true, "Output", h("pre", { class: "wf-output" }, output.length > 20000 ? `${output.slice(0, 20000)}\n…` : output)) : "",
      logs.length ? this.fold(`log:${block.id}`, true, `Log (${logs.length})`, h("pre", { class: "wf-output wf-run-log" }, logs.join("\n"))) : "");
  }
}
