/**
 * The document an HTML/SVG preview is drawn from. A file's own page is transparent by default
 * inside a frame, so its text would sit on the app's dark ground; the CSS system colours give it
 * a paper and ink that follow the user's appearance (`Canvas`/`CanvasText`), without a raw colour.
 * A page's own background and colours still win where it sets them.
 *
 * The markup is the file's own, spliced as text: draw the result only in `SandboxedHtml`'s
 * `sandbox=""` frame, where scripts, forms and remote loads are off. Do not render it unsandboxed.
 */
const PAPER = "<style>html,body{background:Canvas;color:CanvasText;margin:0}</style>";

/** The markup to draw in the sandboxed frame: an SVG is wrapped in a page, HTML gets the paper. */
export function previewDocument(markup: string, isSvg: boolean): string {
  if (isSvg) {
    return `<!doctype html><html><head>${PAPER}<style>svg{display:block;max-width:100%;height:auto}</style></head><body>${markup}</body></html>`;
  }
  const head = /<head[^>]*>/i.exec(markup);
  if (head) {
    const at = (head.index ?? 0) + head[0].length;
    return `${markup.slice(0, at)}${PAPER}${markup.slice(at)}`;
  }
  return `${PAPER}${markup}`;
}
