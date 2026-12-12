import { ChevronRight } from "lucide-react";
import { MarkdownRenderer } from "../MarkdownRenderer";
import type { ChatMessage } from "../../types";

type Compaction = NonNullable<ChatMessage["compaction"]>;

const WORD: Record<NonNullable<Compaction["status"]>, string> = {
  in_progress: "Compacting context…",
  completed: "Context compacted",
  failed: "Compaction failed",
  cancelled: "Compaction cancelled",
};

export interface CompactedLineProps {
  status?: Compaction["status"];
  summary?: string;
  error?: string;
}

/** Where the agent compacted its context: a line between hairlines, and its summary when it sent one. */
export function CompactedLine({ status = "completed", summary, error }: CompactedLineProps) {
  return (
    <div className="flex w-full flex-col gap-2">
      <div role="note" className="flex w-full items-center gap-3 self-stretch text-caption text-fg-subtle">
        <span aria-hidden="true" className="h-px flex-1 bg-border" />
        <span className="min-w-0 text-center">{WORD[status] ?? WORD.completed}</span>
        <span aria-hidden="true" className="h-px flex-1 bg-border" />
      </div>
      {error && status === "failed" && <p className="text-caption text-danger">{error}</p>}
      {summary && (
        <details className="group text-caption">
          <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-fg-subtle hover:text-fg-secondary [&::-webkit-details-marker]:hidden">
            <ChevronRight className="h-3 w-3 transition-transform group-open:rotate-90" aria-hidden="true" />
            <span>Summary</span>
          </summary>
          <div className="mt-2 border-l border-border pl-3 text-ui-sm text-fg-muted">
            <MarkdownRenderer content={summary} />
          </div>
        </details>
      )}
    </div>
  );
}
