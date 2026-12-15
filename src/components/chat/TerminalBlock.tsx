import { Terminal } from "lucide-react";
import type { TerminalState } from "../../types";
import { terminalOutputText } from "../../lib/terminal-output";
import { escapeVisibleLines } from "../../lib/visible-text";

function statusWord(state: TerminalState): string {
  const exit = state.exitStatus;
  if (!exit) return "Running";
  if (exit.signal) return escapeVisibleLines(exit.signal);
  if (exit.exitCode !== undefined) return `Exit ${exit.exitCode}`;
  return "Exited";
}

/**
 * An agent-owned ACP v2 display terminal: its command and output on the
 * terminal ground. It has no input, so output stays a sanitized transcript.
 */
export function TerminalBlock({ state }: { state: TerminalState }) {
  const command = state.command ? escapeVisibleLines(state.command.slice(0, 2000)) : "Terminal";
  const output = terminalOutputText(state.output);
  const isExited = state.exitStatus !== undefined;
  return (
    <section
      aria-label={`Terminal ${command}`}
      className="my-2 overflow-hidden rounded-md border border-border bg-terminal-bg"
    >
      <header className="flex items-center gap-2 border-b border-terminal-surface px-2.5 py-1 text-caption">
        <Terminal size={12} aria-hidden="true" className="shrink-0 text-terminal-fg-muted" />
        <span className="min-w-0 flex-1 truncate font-mono text-terminal-fg" title={command}>
          {command}
        </span>
        <span className={`shrink-0 font-mono tabular-nums ${isExited ? "text-terminal-fg-muted" : "text-status-running"}`}>
          {statusWord(state)}
        </span>
      </header>
      {output ? (
        <pre
          aria-label="Terminal output"
          className="max-h-60 overflow-auto whitespace-pre-wrap bg-terminal-bg px-2.5 py-2 font-mono text-caption leading-[17px] text-terminal-fg select-text"
        >
          {output}
        </pre>
      ) : (
        <p className="bg-terminal-bg px-2.5 py-2 text-caption text-terminal-fg-subtle">
          {isExited ? "This command printed no output." : "No output yet."}
        </p>
      )}
      {state.truncated && (
        <p className="border-t border-terminal-surface px-2.5 py-1 text-caption text-terminal-fg-subtle">
          Earlier output was left out.
        </p>
      )}
    </section>
  );
}
