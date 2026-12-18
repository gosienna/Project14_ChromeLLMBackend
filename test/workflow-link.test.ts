import { describe, expect, it } from "vitest";
import { classifyWorkflowLink, originPermission } from "../src/shared/workflow-link";

describe("classifyWorkflowLink", () => {
  it("keeps plain https links", () => {
    expect(classifyWorkflowLink(" https://example.com/a/notes.workflow.json ")).toEqual({ kind: "https", url: "https://example.com/a/notes.workflow.json", host: "example.com" });
  });

  it("turns GitHub file pages and gists into raw files", () => {
    expect(classifyWorkflowLink("https://github.com/o/r/blob/main/apps/x.workflow.json")).toMatchObject({ kind: "https", url: "https://raw.githubusercontent.com/o/r/main/apps/x.workflow.json", host: "raw.githubusercontent.com" });
    expect(classifyWorkflowLink("https://gist.github.com/someone/0123abcd")).toMatchObject({ url: "https://gist.githubusercontent.com/someone/0123abcd/raw" });
    // Other GitHub pages stay as they are.
    expect(classifyWorkflowLink("https://github.com/o/r")).toMatchObject({ url: "https://github.com/o/r" });
  });

  it("asks Dropbox for the file", () => {
    expect(classifyWorkflowLink("https://www.dropbox.com/s/abc/x.workflow.json?dl=0")).toMatchObject({ url: "https://www.dropbox.com/s/abc/x.workflow.json?dl=1" });
  });

  it("recognizes Google Drive files and folders", () => {
    expect(classifyWorkflowLink("https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view?usp=sharing")).toEqual({ kind: "drive-file", id: "1AbCdEfGhIjKlMnOp" });
    expect(classifyWorkflowLink("https://drive.google.com/open?id=1AbCdEfGhIjKlMnOp")).toEqual({ kind: "drive-file", id: "1AbCdEfGhIjKlMnOp" });
    expect(classifyWorkflowLink("https://drive.google.com/drive/u/1/folders/1FolderIdFolderId")).toEqual({ kind: "drive-folder", id: "1FolderIdFolderId" });
    expect(classifyWorkflowLink("https://drive.google.com/drive/my-drive").kind).toBe("invalid");
  });

  it("takes http only from this computer", () => {
    expect(classifyWorkflowLink("http://localhost:8080/x.workflow.json")).toMatchObject({ kind: "https", host: "localhost:8080" });
    expect(classifyWorkflowLink("http://127.0.0.1/x.workflow.json").kind).toBe("https");
    expect(classifyWorkflowLink("http://localhost.example.com/x.json").kind).toBe("invalid");
  });

  it("refuses what isn't an https link", () => {
    for (const s of ["notes.workflow.json", "http://example.com/x.json", "file:///tmp/x.json", "javascript:alert(1)", "https://user:pw@example.com/x.json"]) {
      expect(classifyWorkflowLink(s).kind).toBe("invalid");
    }
  });
});

describe("originPermission", () => {
  it("is the origin's match pattern", () => {
    expect(originPermission("https://raw.githubusercontent.com/o/r/main/x.json")).toBe("https://raw.githubusercontent.com/*");
  });
});
