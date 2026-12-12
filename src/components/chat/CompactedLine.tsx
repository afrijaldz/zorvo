/** Where the agent compacted its context: a line between hairlines, in the chat's own voice. */
export function CompactedLine() {
  return (
    <div role="note" className="flex w-full items-center gap-3 self-stretch text-caption text-fg-subtle">
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
      <span className="min-w-0 text-center">Context compacted</span>
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
    </div>
  );
}
