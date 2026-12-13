import "@testing-library/jest-dom/vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AttachmentViewDialog } from "../components/composer/AttachmentViewDialog";
import type { PdfDocument } from "../lib/pdf-document";

let fileResult: (path: string) => Promise<unknown>;
let previewResult: (path: string) => Promise<unknown>;

const mockInvoke = vi.fn((cmd: string, args?: Record<string, unknown>) => {
  if (cmd === "read_attachment_file") return fileResult((args as { path: string }).path);
  if (cmd === "read_attachment_preview") return previewResult((args as { path: string }).path);
  return Promise.resolve(undefined);
});

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: Record<string, unknown>) => mockInvoke(cmd, args),
}));

const renderPage = vi.fn();
const destroy = vi.fn();
let openResult: () => Promise<PdfDocument>;
vi.mock("../lib/pdf-document", () => ({ openPdf: () => openResult() }));

const bytesOf = (...values: number[]) => new Uint8Array(values).buffer;

async function show(path: string, onClose = vi.fn()) {
  const view = await act(async () => render(<AttachmentViewDialog path={path} onClose={onClose} />));
  return { onClose, ...view };
}

beforeEach(() => {
  mockInvoke.mockClear();
  renderPage.mockReset();
  destroy.mockReset();
  renderPage.mockImplementation(() => ({ done: Promise.resolve(), cancel: vi.fn() }));
  openResult = () => Promise.resolve({ pageCount: 2, firstPageRatio: 1.4, renderPage, destroy });
  URL.createObjectURL = vi.fn(() => "blob:fake-image");
  URL.revokeObjectURL = vi.fn();
});

describe("AttachmentViewDialog", () => {
  it("shows a text attachment that lives outside every workspace", async () => {
    fileResult = () => Promise.resolve({ kind: "text", text: "# Notes\n\nOne line.\n", size: 19 });
    const { onClose } = await show("/Users/me/Downloads/notes.md");

    expect(await screen.findByText(/One line\./)).toBeTruthy();
    expect(screen.getByRole("dialog")).toHaveAccessibleName("notes.md");
    expect(screen.getByText("Text · 19 bytes")).toBeTruthy();
    expect(mockInvoke).toHaveBeenCalledWith("read_attachment_file", { path: "/Users/me/Downloads/notes.md" });

    fireEvent.click(screen.getByRole("button", { name: "Close preview" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("draws the pages of an attached PDF", async () => {
    fileResult = () => Promise.resolve({ kind: "preview", mime: "application/pdf", size: 2048 });
    previewResult = () => Promise.resolve(bytesOf(0x25, 0x50, 0x44, 0x46));
    await show("/Users/me/Downloads/report.pdf");

    expect(await screen.findByRole("region", { name: "Pages of report.pdf" })).toBeTruthy();
    expect(screen.getByText(/2 pages/)).toBeTruthy();
    expect(mockInvoke).toHaveBeenCalledWith("read_attachment_preview", { path: "/Users/me/Downloads/report.pdf" });
  });

  it("says why a file is not shown and offers to show it in Finder", async () => {
    fileResult = () => Promise.resolve({ kind: "binary", size: 4096 });
    await show("/Users/me/Downloads/archive.zip");

    expect(await screen.findByText("This file is binary (4 KB), so it is not shown.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show in Finder" }));
    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("reveal_file_in_finder", {
        path: "/Users/me/Downloads/archive.zip",
      }),
    );
  });

  it("shows the backend's reason when the file cannot be read", async () => {
    fileResult = () => Promise.reject('Cannot read "/Users/me/gone.txt": No such file or directory');
    await show("/Users/me/gone.txt");

    expect(await screen.findByRole("alert")).toHaveTextContent(
      'Cannot read "/Users/me/gone.txt": No such file or directory',
    );
  });

  it("closes on Escape", async () => {
    fileResult = () => Promise.resolve({ kind: "text", text: "hello", size: 5 });
    const { onClose } = await show("/Users/me/hello.txt");
    await screen.findByText("hello");

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});
