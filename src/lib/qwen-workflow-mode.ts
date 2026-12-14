/**
 * Qwen Code offers its Workflow mode in every session it records, but can take it only when workflows are on for
 * the session: Zorvo sets `QWEN_CODE_ENABLE_WORKFLOWS=1` or `QWEN_CODE_DISABLE_WORKFLOWS=1` from its Workflows
 * switch, and Qwen's own settings or sandbox can still refuse it. The option's
 * `_meta["qwen.workflowMode"].available` says which, so Zorvo shows On as unavailable instead of sending a pick
 * Qwen refuses. Zorvo never edits Qwen's settings.
 */
const WORKFLOW_OPTION_ID = 'workflow_mode';
const META_KEY = 'qwen.workflowMode';
/** Qwen's reason when workflows are off for the session. */
const NOT_ENABLED = 'workflow_unavailable';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Why the agent cannot take this choice of this option, in Zorvo's words; undefined when it can. */
export function unavailableChoiceReason(option: Record<string, unknown>, value: string): string | undefined {
  if (option.id !== WORKFLOW_OPTION_ID || value !== 'on' || !isObject(option._meta)) return undefined;
  const state = option._meta[META_KEY];
  if (!isObject(state) || state.available !== false) return undefined;
  return state.reason === NOT_ENABLED
    ? "Turn on Workflows in Zorvo's settings, then reopen this session."
    : 'Qwen Code cannot turn this on in this session.';
}
