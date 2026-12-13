import { useEffect, useId, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { X } from "lucide-react";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import { readAttachmentFile, readAttachmentPreview } from "../../lib/attachment-files";
import { fileNameOf } from "../../lib/attachments";
import { formatSize, PREVIEW_LABEL, type FileContent, type PreviewMime } from "../../lib/file-content";
import { ImagePreview, PdfPreview } from "../files/FilePreview";
import { SandboxedHtml } from "../files/SandboxedHtml";
import { IconButton } from "../ui/IconButton";

export interface AttachmentViewDialogProps {
  /** The session whose transcript lists the file as an attachment. */
  sessionId: string;
  path: string;
  onClose: () => void;
}

type Read =
  | { status: "loading" }
  | { status: "ready"; content: FileContent }
  | { status: "failed"; message: string };

type BytesRead =
  | { status: "loading" }
  | { status: "ready"; bytes: Uint8Array<ArrayBuffer> }
  | { status: "failed"; message: string };

/** "Text · 12 KB", "PDF · 288 KB": what the file is, once it is known. */
function metaLine(content: FileContent | null): string | null {
  if (!content) return null;
  switch (content.kind) {
    case "text":
      return `Text · ${formatSize(content.size)}`;
    case "preview":
      return `${PREVIEW_LABEL[content.mime]} · ${formatSize(content.size)}`;
    case "video":
      return `Video · ${formatSize(content.size)}`;
    case "document":
      return `Word document · ${formatSize(content.size)}`;
    default:
      return formatSize(content.size);
  }
}

/** The bytes of an attached image or PDF, read once the dialog is open. */
function PreviewBody({ sessionId, path, mime, size, name }: { sessionId: string; path: string; mime: PreviewMime; size: number; name: string }) {
  const [read, setRead] = useState<BytesRead>({ status: "loading" });

  useEffect(() => {
    let isCancelled = false;
    setRead({ status: "loading" });
    readAttachmentPreview(sessionId, path).then(
      (bytes) => {
        if (!isCancelled) setRead({ status: "ready", bytes });
      },
      (error: unknown) => {
        if (!isCancelled) setRead({ status: "failed", message: error instanceof Error ? error.message : String(error) });
      },
    );
    return () => {
      isCancelled = true;
    };
  }, [sessionId, path]);

  if (read.status === "loading") return <p className="px-3 py-4 text-ui-sm text-fg-muted">Loading…</p>;
  if (read.status === "failed") {
    return (
      <p role="alert" className="px-3 py-4 text-ui-sm text-danger">
        {read.message}
      </p>
    );
  }
  return mime === "application/pdf" ? (
    <PdfPreview bytes={read.bytes} name={name} size={size} />
  ) : (
    <ImagePreview bytes={read.bytes} mime={mime} name={name} size={size} />
  );
}

/** Why a file is not shown here, and a way to look at it where it lives. */
function Unshown({ children, path }: { children: string; path: string }) {
  const [revealFailed, setRevealFailed] = useState(false);
  return (
    <div className="flex flex-col items-start gap-2 px-3 py-4">
      <p className="text-ui-sm text-fg-muted">{children}</p>
      <button
        type="button"
        className="focus-ring rounded-md text-ui-sm text-fg-secondary underline underline-offset-2 hover:text-fg"
        onClick={() => {
          setRevealFailed(false);
          invoke("reveal_file_in_finder", { path }).catch(() => setRevealFailed(true));
        }}
      >
        Show in Finder
      </button>
      {revealFailed && (
        <p role="alert" className="text-caption text-danger">
          Zorvo could not show that file.
        </p>
      )}
    </div>
  );
}

function Body({ content, sessionId, path, name }: { content: FileContent; sessionId: string; path: string; name: string }) {
  switch (content.kind) {
    case "text":
      return (
        // Focusable: WebKit does not let the keyboard into a scroll container.
        <pre
          role="region"
          tabIndex={0}
          aria-label={`Contents of ${name}`}
          className="focus-ring-inset min-h-0 flex-1 overflow-auto bg-ground p-3 font-mono text-ui-sm whitespace-pre text-fg-secondary select-text"
        >
          {content.text}
        </pre>
      );
    case "preview":
      return <PreviewBody sessionId={sessionId} path={path} mime={content.mime} size={content.size} name={name} />;
    case "binary":
      return <Unshown path={path}>{`This file is binary (${formatSize(content.size)}), so it is not shown.`}</Unshown>;
    case "tooLarge":
      return (
        <Unshown path={path}>
          {`This file is too large to show (${formatSize(content.size)}; the limit is ${formatSize(content.limit)}).`}
        </Unshown>
      );
    case "previewTooLarge":
      return (
        <Unshown path={path}>
          {`This ${content.mime === "application/pdf" ? "PDF" : "image"} is too large to preview (${formatSize(content.size)}; the limit is ${formatSize(content.limit)}).`}
        </Unshown>
      );
    case "video":
      return <Unshown path={path}>Videos are not previewed here.</Unshown>;
    case "document":
      return <SandboxedHtml html={content.html} title={name} />;
  }
}

/** A file attached to a message, read only, over the app, until it is closed. */
export function AttachmentViewDialog({ sessionId, path, onClose }: AttachmentViewDialogProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  // Whether the press that may end as a click began on the overlay, not inside the dialog.
  const pressedOnOverlay = useRef(false);
  const [read, setRead] = useState<Read>({ status: "loading" });
  const name = fileNameOf(path);
  const meta = metaLine(read.status === "ready" ? read.content : null);
  useFocusTrap(dialogRef);

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  useEffect(() => {
    let isCancelled = false;
    setRead({ status: "loading" });
    readAttachmentFile(sessionId, path).then(
      (content) => {
        if (!isCancelled) setRead({ status: "ready", content });
      },
      (error: unknown) => {
        if (!isCancelled) setRead({ status: "failed", message: error instanceof Error ? error.message : String(error) });
      },
    );
    return () => {
      isCancelled = true;
    };
  }, [sessionId, path]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-overlay px-4"
      // A selection that starts in the text and ends here still fires a click on this overlay: only a
      // press that began on it closes the dialog.
      onMouseDown={(event) => {
        pressedOnOverlay.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        const startedHere = pressedOnOverlay.current;
        pressedOnOverlay.current = false;
        if (startedHere && event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="flex max-h-[85vh] w-full max-w-[720px] flex-col rounded-xl border border-border bg-surface-2 text-fg-secondary shadow-dialog"
        onClick={(event) => event.stopPropagation()}
      >
        {/* One row: the name gives way, the kind and Close never do. */}
        <header className="flex items-center gap-2 py-2.5 pr-3 pl-4">
          <h2 id={titleId} className="min-w-0 flex-1 truncate text-ui font-medium text-fg" title={path}>
            {name}
          </h2>
          {meta && <p className="shrink-0 text-caption text-fg-subtle">{meta}</p>}
          <IconButton ref={closeRef} label="Close preview" onClick={onClose}>
            <X size={15} aria-hidden="true" />
          </IconButton>
        </header>

        <div className="mx-3 mb-3 flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-ground">
          {read.status === "loading" && <p className="px-3 py-4 text-ui-sm text-fg-muted">Loading…</p>}
          {read.status === "failed" && (
            <p role="alert" className="px-3 py-4 text-ui-sm text-danger">
              {read.message}
            </p>
          )}
          {read.status === "ready" && <Body content={read.content} sessionId={sessionId} path={path} name={name} />}
        </div>
      </div>
    </div>
  );
}
