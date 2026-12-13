import { previewDocument } from "../../lib/preview-document";

/**
 * A file's own HTML or SVG, drawn in a fully sandboxed frame: scripts, forms, popups,
 * same-origin access and top navigation are off, and the app's CSP keeps it from loading
 * anything remote. A page that needs scripts shows its markup only.
 */
export function SandboxedHtml({ html, title, isSvg = false }: { html: string; title: string; isSvg?: boolean }) {
  return (
    <div className="min-h-0 flex-1">
      <iframe
        title={`Preview of ${title}`}
        srcDoc={previewDocument(html, isSvg)}
        sandbox=""
        referrerPolicy="no-referrer"
        className="h-full w-full border-0"
      />
    </div>
  );
}
