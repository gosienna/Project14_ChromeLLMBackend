import { describe, expect, it } from "vitest";
import { MAX_TEXT_CHARS, capText, composeInput, describe as describeItem, kindOf, looksBinary, type Attachment } from "../src/ui/chat/compose";
import { checkInputs } from "../src/offscreen/inputs";
import { encodeWav, wavSeconds } from "../src/shared/wav";
import type { Modality } from "../src/shared/protocol";

const txt: Attachment = { kind: "text", name: "notes.txt", size: 5, text: "hello", truncated: false };
const svg: Attachment = { kind: "text", name: 'a"b.svg', size: 9, text: "<svg/>", truncated: false };
const pdf: Attachment = { kind: "pdf", name: "doc.pdf", size: 9, data: "JVBERi0=", pages: 2, text: "--- page 1 ---\nHi" };
const audio: Attachment = { kind: "audio", name: "memo.m4a", size: 9, data: "UklGRg==", seconds: 3, url: "blob:x" };
const image: Attachment = { kind: "image", name: "p.png", size: 9, mimeType: "image/png", data: "iVBORw0KGgo=", url: "blob:y" };

describe("kindOf", () => {
  it("sorts files by type and extension; SVG is text", () => {
    expect(kindOf({ name: "a.png", type: "image/png" })).toBe("image");
    expect(kindOf({ name: "a.svg", type: "image/svg+xml" })).toBe("text");
    expect(kindOf({ name: "a.mp3", type: "audio/mpeg" })).toBe("audio");
    expect(kindOf({ name: "a.m4a", type: "" })).toBe("audio");
    expect(kindOf({ name: "a.pdf", type: "application/pdf" })).toBe("pdf");
    expect(kindOf({ name: "a.ts", type: "video/mp2t" })).toBe("text");
    expect(kindOf({ name: "data.json", type: "application/json" })).toBe("text");
    expect(kindOf({ name: "x.zip", type: "application/zip" })).toBeNull();
  });

  it("spots binary content and caps text", () => {
    expect(looksBinary(new Uint8Array([104, 0, 105]))).toBe(true);
    expect(looksBinary(new TextEncoder().encode("plain"))).toBe(false);
    expect(capText("x".repeat(MAX_TEXT_CHARS + 1))).toEqual({ text: "x".repeat(MAX_TEXT_CHARS), truncated: true });
  });
});

describe("composeInput", () => {
  const all: Modality[] = ["text", "image", "audio", "pdf"];

  it("inlines text files ahead of the words, with escaped names", () => {
    const m = composeInput("explain", [txt, svg], ["text"]);
    expect(m.content).toBe('<file name="notes.txt">\nhello\n</file>\n\n<file name="a&quot;b.svg">\n<svg/>\n</file>\n\nexplain');
    expect(m.files).toBeUndefined();
    expect(m.images).toBeUndefined();
  });

  it("sends a PDF natively where the backend reads PDFs, else its text", () => {
    expect(composeInput("", [pdf], all)).toEqual({ role: "user", content: "", files: [{ mimeType: "application/pdf", data: pdf.data, name: "doc.pdf" }] });
    const asText = composeInput("q", [pdf], ["text", "image"]);
    expect(asText.files).toBeUndefined();
    expect(asText.content).toBe('<file name="doc.pdf" pages="2">\n--- page 1 ---\nHi\n</file>\n\nq');
  });

  it("notes a PDF without text", () => {
    expect(composeInput("", [{ ...pdf, text: "  " }], ["text"]).content).toContain("No text found");
  });

  it("sends images and audio as their own parts (the host refuses what the backend can't take)", () => {
    const m = composeInput("hi", [image, audio], ["text"]);
    expect(m.images).toEqual([{ mimeType: "image/png", data: image.data }]);
    expect(m.files).toEqual([{ mimeType: "audio/wav", data: audio.data, name: "memo.wav" }]);
    expect(m.content).toBe("hi");
  });

  it("warns per item on backends that can't take it", () => {
    expect(describeItem(audio, ["text"]).warn).toMatch(/audio/);
    expect(describeItem(audio, all).warn).toBeUndefined();
    expect(describeItem(image, ["text"]).warn).toMatch(/images/);
    expect(describeItem(pdf, ["text"]).detail).toMatch(/as text/);
    expect(describeItem(pdf, all).detail).toMatch(/as PDF/);
  });
});

describe("encodeWav", () => {
  it("writes a 16-bit mono PCM header and clipped samples", () => {
    const wav = encodeWav(new Float32Array([0, 1, -1, 2]), 16_000);
    const v = new DataView(wav.buffer);
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe("RIFF");
    expect(new TextDecoder().decode(wav.subarray(8, 16))).toBe("WAVEfmt ");
    expect([v.getUint16(20, true), v.getUint16(22, true), v.getUint32(24, true), v.getUint16(34, true)]).toEqual([1, 1, 16_000, 16]);
    expect(v.getUint32(40, true)).toBe(8);
    expect([v.getInt16(44, true), v.getInt16(46, true), v.getInt16(48, true), v.getInt16(50, true)]).toEqual([0, 32767, -32768, 32767]);
    expect(wavSeconds(44 + 32_000)).toBe(1);
  });
});

describe("checkInputs", () => {
  const backend = (inputs: Modality[]) => ({ acceptsImages: () => inputs.includes("image"), inputs: () => inputs, describe: () => ({ name: "M", backend: "x" }) });
  const wav = { mimeType: "audio/wav" as const, data: "UklGRg==", name: "r.wav" };

  it("refuses audio and PDFs a backend can't read, with a Prompt API error", () => {
    expect(() => checkInputs(backend(["text", "image", "pdf"]), [{ role: "user", content: "", files: [wav] }])).toThrow(/does not accept audio/);
    expect(() => checkInputs(backend(["text"]), [{ role: "user", content: "", files: [{ ...wav, mimeType: "application/pdf" }] }])).toThrow(/PDFs/);
    expect(() => checkInputs(backend(["text", "audio"]), [{ role: "user", content: "", files: [wav] }])).not.toThrow();
    try {
      checkInputs(backend(["text"]), [{ role: "user", content: "", files: [wav] }]);
    } catch (e) {
      expect((e as Error).name).toBe("NotSupportedError");
    }
  });
});
