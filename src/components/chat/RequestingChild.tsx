import { escapeVisible } from "../../lib/visible-text";

/** Keep the agent-supplied child id visibly distinct from the app's agent name. */
export function RequestingChild({ id }: { id?: string }) {
  if (typeof id !== "string" || !id) return null;
  return (
    <p className="break-all text-ui-sm text-fg-muted">
      Requested by subagent <bdi className="font-mono">{escapeVisible(id)}</bdi>
    </p>
  );
}
