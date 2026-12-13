import "@testing-library/jest-dom/vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AttachmentViewDialog } from "../components/composer/AttachmentViewDialog";
import { AttachmentChips } from "../components/composer/AttachmentChips";
import type { PdfDocument } from "../lib/pdf-document";

const SESSION = "s-1";

let fileResult: (sessionId: string, path: string) => Promise<unknown>;
let previewResult: (sessionId: string, path: string) => Promise<unknown>;

const mockInvoke = vi.fn((cmd: string, args?: Record<string, unknown>) => {
  const { sessionId, path } = (args ?? {}) as { sessionId: string; path: string };
  if (cmd === "read_attachment_file") return fileResult(sessionId, path);
  if (cmd === "read_attachment_preview") return previewResult(sessionId, path);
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
  const view = await act(async () => render(<AttachmentViewDialog sessionId={SESSION} path={path} onClose={onClose} />));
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
    expect(mockInvoke).toHaveBeenCalledWith("read_attachment_file", {
      sessionId: SESSION,
      path: "/Users/me/Downloads/notes.md",
    });

    fireEvent.click(screen.getByRole("button", { name: "Close preview" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("draws the pages of an attached PDF", async () => {
    fileResult = () => Promise.resolve({ kind: "preview", mime: "application/pdf", size: 2048 });
    previewResult = () => Promise.resolve(bytesOf(0x25, 0x50, 0x44, 0x46));
    await show("/Users/me/Downloads/report.pdf");

    expect(await screen.findByRole("region", { name: "Pages of report.pdf" })).toBeTruthy();
    expect(screen.getByText(/2 pages/)).toBeTruthy();
    expect(mockInvoke).toHaveBeenCalledWith("read_attachment_preview", {
      sessionId: SESSION,
      path: "/Users/me/Downloads/report.pdf",
    });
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

  it("shows the backend's refusal, which names no path", async () => {
    fileResult = () => Promise.reject("That file is not attached to this session.");
    await show("/Users/me/gone.txt");

    expect(await screen.findByRole("alert")).toHaveTextContent("That file is not attached to this session.");
  });

  it("closes on Escape", async () => {
    fileResult = () => Promise.resolve({ kind: "text", text: "hello", size: 5 });
    const { onClose } = await show("/Users/me/hello.txt");
    await screen.findByText("hello");

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });

  it("closes on the overlay, but not when a selection that began inside ends there", async () => {
    fileResult = () => Promise.resolve({ kind: "text", text: "hello", size: 5 });
    const { onClose } = await show("/Users/me/hello.txt");
    const text = await screen.findByText("hello");
    const overlay = screen.getByRole("dialog").parentElement as HTMLElement;

    fireEvent.mouseDown(text);
    fireEvent.click(overlay);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.mouseDown(overlay);
    fireEvent.click(overlay);
    expect(onClose).toHaveBeenCalled();
  });
});

describe("AttachmentChips", () => {
  it("opens a sent message's file, and leaves one still in the composer plain", async () => {
    fileResult = () => Promise.resolve({ kind: "text", text: "hello", size: 5 });
    const sent = render(<AttachmentChips paths={["/Users/me/notes.md"]} sessionId={SESSION} />);

    fireEvent.click(screen.getByRole("button", { name: "Open notes.md" }));
    expect(await screen.findByRole("heading", { name: "notes.md" })).toBeTruthy();
    sent.unmount();

    render(<AttachmentChips paths={["/Users/me/notes.md"]} onRemove={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Open notes.md" })).toBeNull();
  });
});
