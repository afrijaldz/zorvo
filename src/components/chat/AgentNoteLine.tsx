/** A line Zorvo says for the agent: a goal it set, or a hook that ended the turn. */
export function AgentNoteLine({ text, tone = "quiet" }: { text: string; tone?: "quiet" | "warning" }) {
  return (
    <div
      role="note"
      className={`flex w-full items-center gap-3 self-stretch text-caption ${
        tone === "warning" ? "text-status-attention" : "text-fg-subtle"
      }`}
    >
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
      <span className="min-w-0 text-center">{text}</span>
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
    </div>
  );
}
