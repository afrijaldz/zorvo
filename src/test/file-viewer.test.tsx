import "@testing-library/jest-dom/vitest";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act, within } from "@testing-library/react";
import { FileLines, FileViewer, type FileViewerProps } from "../components/files/FileViewer";

describe("FileLines", () => {
  it("is memoized, so a render of the window that changes nothing about the file does not rebuild its rows", () => {
    expect((FileLines as unknown as { $$typeof: symbol }).$$typeof).toBe(Symbol.for("react.memo"));
  });
});

const ROOT = "/Users/test/proj";

let fileResult: () => Promise<unknown> = () => Promise.resolve({ kind: "text", text: "const a = 1;\nlet b;\n", size: 20 });
/** Line 1 replaced, line 2 new. */
let diffResult: () => Promise<unknown> = () => Promise.resolve("@@ -1 +1,2 @@\n-const a = 0;\n+const a = 1;\n+let b;\n");

const mockInvoke = vi.fn((cmd: string, args?: Record<string, unknown>) => {
  if (cmd === "read_workspace_file") return fileResult();
  if (cmd === "open_path") return Promise.resolve(undefined);
  if (cmd === "session_file_diff") return diffResult();
  return Promise.resolve(args === undefined ? undefined : null);
});

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: Record<string, unknown>) => mockInvoke(cmd, args),
}));

async function renderViewer(overrides: Partial<FileViewerProps> = {}) {
  const props: FileViewerProps = {
    rootPath: ROOT,
    relativePath: "src/a.ts",
    version: 0,
    onBack: vi.fn(),
    onInsertPath: vi.fn(),
    ...overrides,
  };
  const view = await act(async () => render(<FileViewer {...props} />));
  return { props, ...view };
}

beforeEach(() => {
  mockInvoke.mockClear();
  fileResult = () => Promise.resolve({ kind: "text", text: "const a = 1;\nlet b;\n", size: 20 });
  diffResult = () => Promise.resolve("@@ -1 +1,2 @@\n-const a = 0;\n+const a = 1;\n+let b;\n");
});

afterEach(() => {
  vi.useRealTimers();
});

describe("FileViewer — Markdown preview", () => {
  it("opens a Markdown file as its page, and switches to raw and back", async () => {
    fileResult = () => Promise.resolve({ kind: "text", text: "# Agents\n\nSome **bold** text.\n", size: 30 });
    await renderViewer({ relativePath: "docs/AGENTS.md" });

    const view = screen.getByRole("group", { name: "File view" });
    expect(within(view).getByRole("button", { name: "Preview" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("heading", { level: 1, name: "Agents" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Contents of AGENTS.md" })).toBeNull();

    fireEvent.click(within(view).getByRole("button", { name: "Raw" }));
    expect(screen.getByRole("region", { name: "Contents of AGENTS.md" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Raw" })).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(screen.getByRole("heading", { level: 1, name: "Agents" })).toBeInTheDocument();
  });

  it("keeps any other file raw, with no preview switch", async () => {
    await renderViewer();

    expect(screen.queryByRole("group", { name: "File view" })).toBeNull();
    expect(screen.getByRole("region", { name: "Contents of a.ts" })).toBeInTheDocument();
  });

  it("starts in preview again when another Markdown file opens", async () => {
    fileResult = () => Promise.resolve({ kind: "text", text: "# One\n", size: 5 });
    const { rerender, props } = await renderViewer({ relativePath: "one.md" });
    fireEvent.click(screen.getByRole("button", { name: "Raw" }));
    expect(screen.getByRole("region", { name: "Contents of one.md" })).toBeInTheDocument();

    await act(async () => {
      rerender(<FileViewer {...props} relativePath="two.md" />);
    });
    expect(await screen.findByRole("heading", { level: 1, name: "One" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preview" })).toHaveAttribute("aria-pressed", "true");
  });
});

describe("FileViewer — more previews", () => {
  it("shows a JSON file as a tree, and its source on Raw", async () => {
    fileResult = () => Promise.resolve({ kind: "text", text: '{"name":"Zorvo","checks":{"passing":2}}\n', size: 40 });
    await renderViewer({ relativePath: "data.json" });

    expect(screen.getByText('"Zorvo"')).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "File view" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Raw" }));
    expect(screen.getByRole("region", { name: "Contents of data.json" })).toBeInTheDocument();
  });

  it("says a broken JSON file cannot be read, and keeps Raw a click away", async () => {
    fileResult = () => Promise.resolve({ kind: "text", text: "{ nope", size: 6 });
    await renderViewer({ relativePath: "broken.json" });

    expect(screen.getByRole("alert")).toHaveTextContent(/could not be read/);
    expect(screen.getByRole("button", { name: "Raw" })).toBeInTheDocument();
  });

  it("shows a YAML file as a tree", async () => {
    fileResult = () => Promise.resolve({ kind: "text", text: "name: Zorvo\nchecks:\n  passing: 2\n", size: 30 });
    await renderViewer({ relativePath: "config.yaml" });

    expect(screen.getByText('"Zorvo"')).toBeInTheDocument();
    expect(screen.getByText(/passing/)).toBeInTheDocument();
  });

  it("shows CSV rows as a table, and TSV by its tab", async () => {
    fileResult = () => Promise.resolve({ kind: "text", text: "name,qty\nApple,3\nPear,5\n", size: 26 });
    await renderViewer({ relativePath: "stock.csv" });

    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "name" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "Apple" })).toBeInTheDocument();

    fileResult = () => Promise.resolve({ kind: "text", text: "name\tqty\nKiwi\t7\n", size: 16 });
    await act(async () => {
      render(<FileViewer rootPath={ROOT} relativePath="stock.tsv" version={0} onBack={vi.fn()} onInsertPath={vi.fn()} />);
    });
    expect(screen.getByRole("cell", { name: "Kiwi" })).toBeInTheDocument();
  });

  it("draws HTML and SVG in a sandboxed frame with no scripts", async () => {
    fileResult = () => Promise.resolve({ kind: "text", text: "<h1>Hello</h1>", size: 14 });
    await renderViewer({ relativePath: "page.html" });

    const html = screen.getByTitle("Preview of page.html");
    expect(html.tagName).toBe("IFRAME");
    expect(html).toHaveAttribute("sandbox", "");
    expect(html.getAttribute("srcdoc")).toContain("<h1>Hello</h1>");

    fileResult = () => Promise.resolve({ kind: "text", text: '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>', size: 60 });
    await act(async () => {
      render(<FileViewer rootPath={ROOT} relativePath="icon.svg" version={0} onBack={vi.fn()} onInsertPath={vi.fn()} />);
    });
    expect(screen.getByTitle("Preview of icon.svg")).toHaveAttribute("sandbox", "");
  });

  it("shows a Word document in the same sandboxed frame", async () => {
    fileResult = () => Promise.resolve({ kind: "document", html: "<p>Hello from Word</p>", size: 2048 });
    await renderViewer({ relativePath: "note.docx" });

    expect(screen.getByTitle("Preview of note.docx")).toHaveAttribute("sandbox", "");
    expect(screen.getByText("Word document · 2 KB · Read only")).toBeInTheDocument();
  });

  it("shows no changed-line switch on a Word document", async () => {
    fileResult = () => Promise.resolve({ kind: "document", html: "<p>Hi</p>", size: 2048 });
    await renderViewer({ relativePath: "note.docx", marker: "modified" });

    expect(screen.queryByText("Mark changed lines")).toBeNull();
  });

  it("stops a huge JSON tree at the node budget", async () => {
    const items = Array.from({ length: 2_100 }, (_, index) => index);
    fileResult = () => Promise.resolve({ kind: "text", text: JSON.stringify(items), size: 10_000 });
    await renderViewer({ relativePath: "big.json" });

    expect(screen.getByText("… more entries are not shown.")).toBeInTheDocument();
  });
});

describe("FileViewer — header", () => {
  it("goes back to the tree from its Files button", async () => {
    const { props } = await renderViewer();

    fireEvent.click(screen.getByRole("button", { name: "Files" }));
    expect(props.onBack).toHaveBeenCalled();
  });

  it("shows the path as a mono breadcrumb with its marker", async () => {
    await renderViewer({ marker: "modified" });

    const path = screen.getByRole("heading", { level: 3, name: /a\.ts/ });
    expect(path).toHaveTextContent("src/a.ts");
    expect(path).toHaveClass("font-mono");
    expect(within(path).getByText("M")).toHaveClass("text-status-attention");
    expect(within(path).getByText("Modified")).toHaveClass("sr-only");
  });

  it("adds the file to the prompt, opens it in its app, and copies its path", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { props } = await renderViewer();

    fireEvent.click(screen.getByRole("button", { name: "Add a.ts to prompt" }));
    expect(props.onInsertPath).toHaveBeenCalledWith(`${ROOT}/src/a.ts`);

    fireEvent.click(screen.getByRole("button", { name: "Open in editor" }));
    expect(mockInvoke).toHaveBeenCalledWith("open_path", { root: ROOT, relative: "src/a.ts" });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy path" }));
    });
    expect(writeText).toHaveBeenCalledWith(`${ROOT}/src/a.ts`);
    expect(screen.getByRole("button", { name: "Path copied" })).toBeInTheDocument();
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByRole("button", { name: "Copy path" })).toBeInTheDocument();
  });
});

describe("FileViewer — changed lines", () => {
  const gutterOf = (line: number) =>
    screen.getByRole("region", { name: "Contents of a.ts" }).querySelector(`[data-line="${line}"] [data-gutter]`);

  it("marks the lines that changed, by kind, from the file's diff against HEAD", async () => {
    await renderViewer({ marker: "modified", filesPrefix: "" });

    await screen.findByLabelText("Mark changed lines");
    // One line removed and two added in one run: both added lines replace something, so both are modified.
    expect(gutterOf(1)).toHaveClass("bg-status-attention");
    expect(gutterOf(2)).toHaveClass("bg-status-attention");
  });

  it("marks an added line in the running color", async () => {
    diffResult = () => Promise.resolve("@@ -0,0 +1,2 @@\n+const a = 1;\n+let b;\n");
    await renderViewer({ marker: "added", filesPrefix: "" });

    await screen.findByLabelText("Mark changed lines");
    expect(gutterOf(1)).toHaveClass("bg-status-running");
    expect(gutterOf(2)).toHaveClass("bg-status-running");
  });

  it("hides the marks when Mark changed lines is unticked", async () => {
    await renderViewer({ marker: "modified", filesPrefix: "" });

    const box = await screen.findByLabelText("Mark changed lines");
    expect(box).toBeChecked();
    fireEvent.click(box);
    expect(gutterOf(1)).toBeNull();
  });

  it("reads no diff and offers no checkbox for a file without changes", async () => {
    await renderViewer({ filesPrefix: "" });

    expect(screen.queryByLabelText("Mark changed lines")).toBeNull();
    expect(mockInvoke.mock.calls.filter(([cmd]) => cmd === "session_file_diff")).toHaveLength(0);
  });

  it("reads the diff by the file's path in its repository, for a folder below the root", async () => {
    await renderViewer({ marker: "modified", filesPrefix: "app/" });

    await screen.findByLabelText("Mark changed lines");
    expect(mockInvoke).toHaveBeenCalledWith("session_file_diff", { path: ROOT, file: "app/src/a.ts", target: "head" });
  });
});

describe("FileViewer — adding lines to the prompt", () => {
  /** Selects from the start of `firstLine`'s code to the end of `lastLine`'s, as a drag would, and lets go. */
  function selectLines(firstLine: number, lastLine: number) {
    const body = screen.getByRole("region", { name: "Contents of a.ts" });
    const codeOf = (line: number) => body.querySelector(`[data-line="${line}"]`)!.lastElementChild!;
    const range = document.createRange();
    range.setStart(codeOf(firstLine), 0);
    range.setEnd(codeOf(lastLine), codeOf(lastLine).childNodes.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    fireEvent.mouseUp(body);
  }

  it("offers to add the selected lines, and adds them as a fenced quote", async () => {
    const onInsertText = vi.fn();
    await renderViewer({ onInsertText });

    selectLines(1, 2);
    fireEvent.click(screen.getByRole("button", { name: "Add lines 1–2 to prompt" }));
    expect(onInsertText).toHaveBeenCalledWith("`src/a.ts` lines 1–2:\n\n```ts\nconst a = 1;\nlet b;\n```");
    expect(screen.queryByRole("button", { name: /^Add lines?/ })).toBeNull();
  });

  it("words a single line in the singular", async () => {
    await renderViewer({ onInsertText: vi.fn() });

    selectLines(2, 2);
    expect(screen.getByRole("button", { name: "Add line 2 to prompt" })).toBeInTheDocument();
  });

  it("drops the offer on Escape, wherever focus is", async () => {
    await renderViewer({ onInsertText: vi.fn() });

    selectLines(1, 2);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("button", { name: /^Add lines?/ })).toBeNull();
  });

  it("drops the offer once the selection goes away, as a click elsewhere does", async () => {
    await renderViewer({ onInsertText: vi.fn() });

    selectLines(1, 2);
    window.getSelection()!.removeAllRanges();
    fireEvent(document, new Event("selectionchange"));
    expect(screen.queryByRole("button", { name: /^Add lines?/ })).toBeNull();
  });

  it("leaves out the next line when the selection ends at its very start, as a triple-click does", async () => {
    await renderViewer({ onInsertText: vi.fn() });

    const body = screen.getByRole("region", { name: "Contents of a.ts" });
    const range = document.createRange();
    range.setStart(body.querySelector('[data-line="1"]')!.lastElementChild!, 0);
    range.setEnd(body.querySelector('[data-line="2"]')!.lastElementChild!, 0);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    fireEvent.mouseUp(body);
    expect(screen.getByRole("button", { name: "Add line 1 to prompt" })).toBeInTheDocument();
  });

  it("lets a keyboard user reach and scroll the file", async () => {
    await renderViewer();

    const body = screen.getByRole("region", { name: "Contents of a.ts" });
    expect(body).toHaveAttribute("tabindex", "0");
    // Inside the inspector's clipped sheet an outer ring would be cut off, so it is drawn inside.
    expect(body).toHaveClass("focus-ring-inset");
    expect(body.className.split(" ")).not.toContain("focus-ring");
  });

  it("offers nothing where no message box can take the lines", async () => {
    await renderViewer();

    selectLines(1, 2);
    expect(screen.queryByRole("button", { name: /^Add lines?/ })).toBeNull();
  });

  it("quotes a CRLF file without its carriage returns", async () => {
    fileResult = () => Promise.resolve({ kind: "text", text: "a\r\nb\r\n", size: 6 });
    const onInsertText = vi.fn();
    await renderViewer({ onInsertText });

    selectLines(1, 2);
    fireEvent.click(screen.getByRole("button", { name: "Add lines 1–2 to prompt" }));
    expect(onInsertText.mock.calls[0][0]).not.toContain("\r");
  });
});

describe("FileViewer — contents", () => {
  it("says the language, the line count and that it is read only", async () => {
    await renderViewer();

    expect(screen.getByText("TypeScript · 2 lines · Read only")).toBeInTheDocument();
  });

  it("numbers each line", async () => {
    await renderViewer();

    const body = screen.getByRole("region", { name: "Contents of a.ts" });
    const rows = body.querySelectorAll("[data-line]");
    expect([...rows].map((row) => row.getAttribute("data-line"))).toEqual(["1", "2"]);
    expect(rows[0].firstElementChild).toHaveTextContent("1");
    expect(rows[0].firstElementChild).toHaveClass("select-none");
    expect(rows[1]).toHaveTextContent("let b;");
  });

  it("draws keywords brighter than the rest, in one color", async () => {
    await renderViewer();

    const body = screen.getByRole("region", { name: "Contents of a.ts" });
    expect(within(body).getByText("const")).toHaveClass("text-fg");
    // The number in the code, not the line number beside it.
    const number = within(body).getAllByText("1").find((element) => !element.classList.contains("select-none"));
    expect(number).toHaveClass("text-fg");
    expect(within(body).getByText("let")).toHaveClass("text-fg");
  });

  it("says one line in the singular", async () => {
    fileResult = () => Promise.resolve({ kind: "text", text: "x", size: 1 });
    await renderViewer();

    expect(screen.getByText("TypeScript · 1 line · Read only")).toBeInTheDocument();
  });

  it("says a binary file is not shown, and offers its app", async () => {
    fileResult = () => Promise.resolve({ kind: "binary", size: 2048 });
    await renderViewer({ relativePath: "logo.png" });

    expect(screen.getByText("This file is binary (2 KB), so it is not shown.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open in editor" })).toBeInTheDocument();
  });

  it("says a file is too large to show", async () => {
    fileResult = () => Promise.resolve({ kind: "tooLarge", size: 1_572_864, limit: 1_048_576 });
    await renderViewer();

    expect(screen.getByText("This file is too large to show (1.5 MB; the limit is 1 MB).")).toBeInTheDocument();
  });

  it("says a file that is gone is no longer here, and keeps the way back", async () => {
    fileResult = () => Promise.reject('Path "src/a.ts" is not accessible: No such file or directory');
    await renderViewer();

    expect(screen.getByText("This file is no longer here.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Files" })).toBeInTheDocument();
  });

  it("shows any other failure in words", async () => {
    fileResult = () => Promise.reject("src/a.ts is not one of your workspaces");
    await renderViewer();

    expect(screen.getByRole("alert")).toHaveTextContent("src/a.ts is not one of your workspaces");
  });

  it("reads the file again when its version moves", async () => {
    const { rerender, props } = await renderViewer();
    expect(mockInvoke.mock.calls.filter(([cmd]) => cmd === "read_workspace_file")).toHaveLength(1);

    fileResult = () => Promise.resolve({ kind: "text", text: "changed\n", size: 8 });
    await act(async () => {
      rerender(<FileViewer {...props} version={1} />);
    });
    expect(mockInvoke.mock.calls.filter(([cmd]) => cmd === "read_workspace_file")).toHaveLength(2);
    expect(screen.getByRole("region", { name: "Contents of a.ts" })).toHaveTextContent("changed");
  });
});

describe("FileViewer — video", () => {
  afterEach(() => {
    fileResult = () => Promise.resolve({ kind: "text", text: "const a = 1;\nlet b;\n", size: 20 });
  });

  it("plays a video through a media token, never by its path", async () => {
    fileResult = () => Promise.resolve({ kind: "video", mime: "video/mp4", size: 2048 });
    mockInvoke.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "read_workspace_file") return fileResult();
      if (cmd === "media_url_for_file") return Promise.resolve("zorvo-media://localhost/0123456789abcdef0123456789abcdef");
      return Promise.resolve(args === undefined ? undefined : null);
    });
    await renderViewer({ relativePath: "out/wide.mp4" });
    const video = await screen.findByLabelText("wide.mp4");
    expect(video.tagName).toBe("VIDEO");
    expect(video.getAttribute("src")).toBe("zorvo-media://localhost/0123456789abcdef0123456789abcdef");
    expect(mockInvoke).toHaveBeenCalledWith("media_url_for_file", { root: ROOT, relative: "out/wide.mp4" });
    expect(screen.getByText("Video · 2 KB · Read only")).toBeInTheDocument();
  });
});
