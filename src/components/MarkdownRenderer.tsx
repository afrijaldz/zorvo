import { memo, useMemo, useState, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { invoke } from "@tauri-apps/api/core";
import { Copy, Check, Play, Terminal } from "lucide-react";
import { splitMarkdownBlocks } from "../lib/markdown-blocks";
import { OPENABLE_URL } from "../lib/link-menu";
import { requestBrowserOpen } from "../lib/browser";
import { readWindowMode } from "../lib/window-mode";
import { fileLinkPath, isFileLink, requestFileLinkOpen } from "../lib/file-links";
import {
  isRunnableShellLanguage,
  isSingleLineCommand,
  prepareShellCommand,
  requestTerminalFocus,
  requestTerminalRun,
} from "../lib/terminal-run";
import { IconButton } from "./ui/IconButton";

/** A link to a page, which Zorvo's browser can show. */
const WEB_URL = /^https?:\/\//i;

const COPIED_FEEDBACK_MS = 2000;
const LANGUAGE_CLASS = /language-([\w-]+)/;

/** Fenced code with Copy, plus Run/Paste in terminal (`▷`) and Show terminal (`>_`) for shell blocks in the main window. */
function CodeBlock({ language, code }: { language?: string; code: string }) {
  const [isCopied, setIsCopied] = useState(false);
  const [launchedTerminalId, setLaunchedTerminalId] = useState<string | null>(null);
  const isMain = readWindowMode(window.location.search).kind === "main";
  const command = prepareShellCommand(code, language);
  const runnable = isMain && isRunnableShellLanguage(language) && command.length > 0;
  const singleLine = runnable && isSingleLineCommand(command);

  const handleCopy = () => {
    if (!navigator?.clipboard?.writeText) return;
    navigator.clipboard.writeText(singleLine ? command : code);
    setIsCopied(true);
    setTimeout(() => setIsCopied(false), COPIED_FEEDBACK_MS);
  };

  const handleRun = () => {
    requestTerminalRun(command, {
      execute: singleLine,
      onLaunched: (terminalId) => setLaunchedTerminalId(terminalId),
    });
  };

  if (singleLine) {
    return (
      <div className="my-2.5 flex items-center justify-between gap-2 rounded-xl border border-border bg-surface-2 px-3 py-2">
        <pre className="min-w-0 flex-1 overflow-x-auto font-mono text-xs text-fg-secondary">
          <code>{code.replace(/\n$/, "")}</code>
        </pre>
        <div className="flex shrink-0 items-center gap-0.5 select-none">
          {launchedTerminalId && (
            <IconButton
              label="Show terminal"
              size="sm"
              onClick={() => requestTerminalFocus(launchedTerminalId)}
            >
              <Terminal className="size-3.5" aria-hidden="true" />
            </IconButton>
          )}
          <IconButton label="Run in terminal" size="sm" onClick={handleRun}>
            <Play className="size-3.5" aria-hidden="true" />
          </IconButton>
          <IconButton label={isCopied ? "Copied" : "Copy code"} size="sm" onClick={handleCopy}>
            {isCopied ? (
              <Check className="size-3.5 text-status-running" aria-hidden="true" />
            ) : (
              <Copy className="size-3.5" aria-hidden="true" />
            )}
          </IconButton>
        </div>
      </div>
    );
  }

  return (
    <div className="my-3 overflow-hidden rounded-xl border border-border bg-ground">
      <div className="flex items-center justify-between border-b border-border bg-surface-2 px-3 py-1.5 text-[11px] font-mono text-fg-muted select-none">
        <span>{language || "text"}</span>
        <div className="flex items-center gap-1.5 select-none">
          {runnable && launchedTerminalId && (
            <IconButton
              label="Show terminal"
              size="xs"
              onClick={() => requestTerminalFocus(launchedTerminalId)}
            >
              <Terminal className="size-3" aria-hidden="true" />
            </IconButton>
          )}
          {runnable && (
            <IconButton label="Paste in terminal" size="xs" onClick={handleRun}>
              <Play className="size-3" aria-hidden="true" />
            </IconButton>
          )}
          <button
            type="button"
            onClick={handleCopy}
            aria-label="Copy code"
            className="focus-ring flex items-center gap-1 rounded text-fg-muted hover:text-fg-secondary transition-colors"
          >
            {isCopied ? (
              <>
                <Check className="h-3 w-3 text-status-running" />
                <span className="text-status-running">Copied</span>
              </>
            ) : (
              <>
                <Copy className="h-3 w-3" />
                <span>Copy</span>
              </>
            )}
          </button>
        </div>
      </div>
      <pre className="p-3 font-mono text-xs text-fg-secondary overflow-x-auto">
        <code>{code}</code>
      </pre>
    </div>
  );
}

/** The text of a node's children, e.g. a code block's source. */
function textOf(children: ReactNode): string {
  if (typeof children === "string") return children;
  if (Array.isArray(children)) return children.map(textOf).join("");
  return "";
}

/**
 * A link to a page opens in Zorvo's browser panel, and anything else it can open
 * (a mail link, or any link in a popout) in the system; a click must never navigate
 * the app's webview away. A path to a file is a button that opens it in the Files tab
 * or shows it in Finder. Anything else is shown as text with its target on hover instead
 * of a link that does nothing.
 */
function ExternalLink({ href, children }: { href?: string; children?: ReactNode }) {
  if (!href || !OPENABLE_URL.test(href)) {
    const file = fileLinkPath(href);
    // A popout has no Files tab and no folder to read a relative path against: there it stays text.
    if (file !== null && readWindowMode(window.location.search).kind === "main") {
      return (
        <button
          type="button"
          title={file}
          onClick={() => requestFileLinkOpen(file)}
          className="focus-ring inline max-w-full cursor-pointer rounded text-left text-fg underline decoration-fg-muted decoration-dotted underline-offset-2 [overflow-wrap:anywhere] hover:decoration-fg"
        >
          {children}
        </button>
      );
    }
    return (
      <span title={href} className="text-fg-secondary underline decoration-dotted decoration-fg-subtle underline-offset-2 [overflow-wrap:anywhere]">
        {children}
      </span>
    );
  }
  return (
    <a
      href={href}
      title={href}
      onClick={(event) => {
        event.preventDefault();
        // A page opens in Zorvo's own browser, beside the chat. A popout has no browser panel and
        // a mail link is not a page, so those go to the system, as the link menu's "Open in browser" does.
        if (WEB_URL.test(href) && readWindowMode(window.location.search).kind === "main") {
          requestBrowserOpen(href);
          return;
        }
        // The backend only refuses what OPENABLE_URL already excludes.
        invoke("open_external_url", { url: href }).catch(() => {});
      }}
      className="focus-ring rounded text-fg underline decoration-fg-muted underline-offset-2 [overflow-wrap:anywhere] hover:decoration-fg"
    >
      {children}
    </a>
  );
}

/** The app loads no remote images (see the CSP), so an image becomes a link to it. */
function ImageLink({ src, alt }: { src?: string; alt?: string }) {
  const label = `Image: ${alt || src || "untitled"}`;
  return <ExternalLink href={typeof src === "string" ? src : undefined}>{label}</ExternalLink>;
}

const COMPONENTS: Components = {
  h1: ({ children }) => <h1 className="pt-2 text-lg font-semibold tracking-tight text-fg [overflow-wrap:anywhere]">{children}</h1>,
  h2: ({ children }) => <h2 className="pt-1 text-base font-semibold tracking-tight text-fg [overflow-wrap:anywhere]">{children}</h2>,
  h3: ({ children }) => <h3 className="text-sm font-semibold tracking-tight text-fg-secondary [overflow-wrap:anywhere]">{children}</h3>,
  h4: ({ children }) => <h4 className="text-sm font-semibold text-fg-secondary [overflow-wrap:anywhere]">{children}</h4>,
  p: ({ children }) => <p className="text-body leading-6 text-fg-secondary break-words [overflow-wrap:anywhere]">{children}</p>,
  ul: ({ children }) => <ul className="my-2 list-disc space-y-1 pl-5 text-body leading-6 text-fg-secondary [overflow-wrap:anywhere]">{children}</ul>,
  ol: ({ children }) => (
    <ol className="my-2 list-decimal space-y-1 pl-5 text-body leading-6 text-fg-secondary [overflow-wrap:anywhere]">{children}</ol>
  ),
  strong: ({ children }) => <strong className="font-semibold text-fg">{children}</strong>,
  blockquote: ({ children }) => (
    <blockquote className="border-l-2 border-border-strong pl-3 text-fg-muted [overflow-wrap:anywhere]">{children}</blockquote>
  ),
  a: ({ href, children }) => <ExternalLink href={href}>{children}</ExternalLink>,
  img: ({ src, alt }) => <ImageLink src={typeof src === "string" ? src : undefined} alt={alt} />,
  table: ({ children }) => (
    // The table sizes to its content and scrolls here instead of squeezing its columns into the
    // chat's width, so a cell never collapses to one letter per line. Focusable for the keyboard.
    <div
      role="region"
      tabIndex={0}
      aria-label="Table"
      className="focus-ring-inset my-3 max-w-full overflow-x-auto rounded-lg border border-border"
    >
      <table className="w-max min-w-full border-collapse text-left text-ui-sm text-fg-secondary">{children}</table>
    </div>
  ),
  th: ({ children }) => (
    <th className="border-b border-border-strong bg-surface-2 px-3 py-2 font-medium text-fg-secondary">{children}</th>
  ),
  td: ({ children }) => (
    <td className="border-b border-border px-3 py-2 align-top [overflow-wrap:break-word]">{children}</td>
  ),
  // Fenced code gets the code block; its <pre> wrapper is replaced, so it is unwrapped here.
  pre: ({ children }) => <>{children}</>,
  code: ({ className, children }) => {
    const language = LANGUAGE_CLASS.exec(className ?? "")?.[1];
    const text = textOf(children);
    if (language || text.includes("\n")) return <CodeBlock language={language} code={text.replace(/\n$/, "")} />;
    return (
      <code className="rounded border border-border bg-surface-2 px-1.5 py-0.5 font-mono text-xs text-fg-secondary [overflow-wrap:anywhere]">
        {children}
      </code>
    );
  },
};

const REMARK_PLUGINS = [remarkGfm];

/**
 * The parser's own rule empties a link with a scheme it does not know, `file://` and `README.md:12` among
 * them. A file link is kept as written: it is drawn as a button or as text, never as an `href` to follow.
 */
const urlTransform: UrlTransform = (url, key) => (key === "href" && isFileLink(url) ? url : defaultUrlTransform(url));

const MarkdownBlock = memo(function MarkdownBlock({ content }: { content: string }) {
  return (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={COMPONENTS} urlTransform={urlTransform}>
      {content}
    </ReactMarkdown>
  );
});

/**
 * Agent replies as GitHub-flavored Markdown (tables, task lists, links,
 * strikethrough). Raw HTML is not rendered. Long streaming replies are split
 * into top-level blocks memoized individually so earlier paragraphs are not
 * reparsed on every streamed frame.
 */
export const MarkdownRenderer = memo(function MarkdownRenderer({ content }: { content: string }) {
  const blocks = useMemo(() => splitMarkdownBlocks(content), [content]);
  return (
    <div className="min-w-0 space-y-3 text-fg-secondary [overflow-wrap:anywhere]">
      {blocks.map((block, index) => (
        <MarkdownBlock key={index} content={block} />
      ))}
    </div>
  );
});
