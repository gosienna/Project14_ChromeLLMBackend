import { describe, expect, it } from "vitest";
import { readReply } from "../src/text-tools";

const LIST = 'EXTENSION_TOOL {"name":"list_files","args":{}}';
const list = { name: "list_files", args: {} };

describe("tool calls written as text", () => {
  it("reads one call, also after Codex's warnings or in a code block", () => {
    for (const s of [LIST, `\n${LIST}\n`, `Warning: slow\n\n${LIST}`, `\`\`\`json\n${LIST}\n\`\`\``, 'EXTENSION_TOOL\n{"name":"list_files"}']) expect(readReply(s)).toEqual({ kind: "calls", calls: [list], ignored: false });
  });
  it("runs several calls in order, a repeated one once, and ignores what follows", () => {
    const read = 'EXTENSION_TOOL {"name":"read_file","args":{"path":"a } \\" { b"}}';
    const args = { name: "read_file", args: { path: 'a } " { b' } };
    expect(readReply(`${LIST}\n${read}`)).toEqual({ kind: "calls", calls: [list, args], ignored: false });
    expect(readReply(`${LIST}${LIST}`)).toEqual({ kind: "calls", calls: [list], ignored: false });
    // A call after made-up results isn't run.
    expect(readReply(`${LIST}\nResult: app.json\n${read}`)).toEqual({ kind: "calls", calls: [list], ignored: true });
  });
  it("runs nothing when it can't be read or comes after other text", () => {
    for (const s of ['EXTENSION_TOOL {"name":"list_files"', 'EXTENSION_TOOL {name:1}', 'EXTENSION_TOOL {"args":{}}', 'EXTENSION_TOOL {"name":"x","args":[]}', `${LIST}\nEXTENSION_TOOL {bad}`, `I'll look.\n\n${LIST}`]) expect(readReply(s).kind).toBe("wrong");
  });
  it("leaves answers alone", () => {
    for (const s of ["", "Done.", "Warning: slow", "The format is EXTENSION_TOOL {…}.", "EXTENSION_TOOL is a prefix"]) expect(readReply(s)).toEqual({ kind: "answer" });
  });
});
