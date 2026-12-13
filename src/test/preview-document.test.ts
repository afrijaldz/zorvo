import { describe, expect, it } from "vitest";
import { previewDocument } from "../lib/preview-document";

describe("previewDocument", () => {
  it("gives a fragment a paper and ink, and keeps its markup", () => {
    const doc = previewDocument("<h1>Hello</h1>", false);

    expect(doc).toContain("background:Canvas");
    expect(doc).toContain("<h1>Hello</h1>");
  });

  it("puts the paper inside an existing head, after it", () => {
    const doc = previewDocument("<html><head><title>x</title></head><body>Hi</body></html>", false);

    expect(doc).toMatch(/<head><style>html,body\{background:Canvas/);
    expect(doc).toContain("<title>x</title>");
  });

  it("wraps an SVG in a page of its own, scaled to the frame", () => {
    const doc = previewDocument('<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>', true);

    expect(doc).toContain("<!doctype html>");
    expect(doc).toContain("svg{display:block;max-width:100%;height:auto}");
    expect(doc).toContain('<circle r="4"/>');
  });
});
