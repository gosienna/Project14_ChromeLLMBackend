// The tools a local agent gets in an app's chat (Build): the app's files, and the sandbox that runs it.
// Only their declarations; page.ts runs them.

import type { AgentTool } from "../../shared/agent-protocol";

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const PATH = { type: "string", description: "A file of the app, such as app.json, globals/style.css or blocks/main/index.html" };
const BLOCK = { type: "string", description: "The block's folder name under blocks/, such as main" };
const REAL = {
  type: "array",
  items: { type: "string", enum: ["tabs", "tool", "writes"] },
  description: "Kinds of calls to make for real instead of faking them: tabs (opens browser tabs), tool (runs the extension's tools), writes (changes the app's saved data). The user is asked first. AI model calls are always real in run_app.",
};

export const ACTIONS = ["click", "type", "select", "check", "press", "wait_for", "outline", "text", "html", "value", "set_input", "get_output", "wait_done", "status"] as const;

export const APP_TOOLS: AgentTool[] = [
  { name: "list_files", description: "List the app's files.", inputSchema: obj({}) },
  {
    name: "read_file",
    description: "Read a text file of the app. Long files come in parts: use from_line for the next one.",
    inputSchema: obj({ path: PATH, from_line: { type: "integer", minimum: 1 }, lines: { type: "integer", minimum: 1 } }, ["path"]),
  },
  { name: "search_files", description: "Find text in the app's files (any case). Returns path:line: text.", inputSchema: obj({ query: { type: "string" } }, ["query"]) },
  {
    name: "edit_file",
    description: "Replace one exact piece of text in a file. old_text must be in the file exactly once.",
    inputSchema: obj({ path: PATH, old_text: { type: "string" }, new_text: { type: "string" } }, ["path", "old_text", "new_text"]),
  },
  {
    name: "write_files",
    description: "Create, replace or delete files, all in one step: if anything is wrong, nothing is saved and the error says why. Give each file its whole content, or delete: true.",
    inputSchema: obj({
      files: { type: "array", minItems: 1, maxItems: 50, items: obj({ path: PATH, content: { type: "string", description: "The whole new content" }, delete: { type: "boolean" } }, ["path"]) },
    }, ["files"]),
  },
  {
    name: "run_app",
    description: "Run one block of the app in the sandbox, from its current files, and say what happened: errors with file and line, logs and what its UI shows. It keeps running for app_action until the next run_app. AI model calls are real; other calls with effects are faked unless named in real.",
    inputSchema: obj({ block: BLOCK, input: { description: "The block's input (api.input), any JSON" }, real: REAL }, ["block"]),
  },
  {
    name: "app_action",
    description: "Use the block that run_app started, as a user would, or look at it. target is a CSS selector or the visible text of a control (text=Save always means the text). click/check/select/type/press act; wait_for waits until target is there; outline, text, html and value read the UI; set_input and get_output use its variables (name); wait_done waits for a once block's output; status returns errors, logs and calls.",
    inputSchema: obj({
      action: { type: "string", enum: [...ACTIONS] },
      target: { type: "string" },
      text: { type: "string", description: "type: the text. press: the key, such as Enter. select: the option" },
      name: { type: "string", description: "set_input, get_output: the variable" },
      value: { description: "set_input: the value; check: true or false" },
      timeout_ms: { type: "integer", minimum: 0, maximum: 120000 },
    }, ["action"]),
  },
  {
    name: "run_tests",
    description: "Run the app's *.test.js files, or only one block's or one file's. Calls are faked, as each test mocks them.",
    inputSchema: obj({ block: BLOCK, file: { type: "string", description: "One test file's name" }, name: { type: "string", description: "Only tests whose name contains this" } }),
  },
];
