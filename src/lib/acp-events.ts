import type {
  ActionCard,
  ChatMessage,
  ChatMessagePart,
  PermissionChoice,
  PlanEntry,
  ToolDetail,
  ToolExecution,
} from '../types';
import { fileNameOf } from './attachments';
import { agentTypeOf, parentToolIdOf, withChildText, withChildThought, withChildTool } from './acp-subagents';
import { countChanges, diffDetail } from './diff-rows';
import { parseGitPatch } from './git-patch';
import { parseUserQuestions } from './user-questions';
import { escapeVisible } from './visible-text';

/**
 * Folds Agent Client Protocol session updates into chat messages.
 *
 * Everything here comes from the agent process, so it is treated as untrusted:
 * shapes are checked and anything unexpected is ignored rather than rendered.
 */

export interface AcpReducerContext {
  sessionId: string;
  now: number;
  createId: (prefix: string) => string;
  /** False while folding a replay: the agent gives no per-message time. */
  hasKnownTime?: boolean;
}

export interface PermissionRequestPayload {
  requestId: string | number;
  toolCall: unknown;
  options: unknown;
  protocol?: 'v1' | 'v2';
  childSessionId?: string;
  /** v2 request text belongs to the question, independently of any tool title. */
  title?: string;
  description?: string;
  subject?: unknown;
}

export type Json = Record<string, unknown>;

export function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** The time fields for a new message: a replay's messages carry no known time. */
export function messageTime(ctx: AcpReducerContext): Pick<ChatMessage, 'timestamp' | 'hasKnownTime'> {
  return ctx.hasKnownTime === false
    ? { timestamp: ctx.now, hasKnownTime: false }
    : { timestamp: ctx.now };
}

/** The text of a content block, or undefined for images, audio and the like. */
export function textOf(content: unknown): string | undefined {
  return isObject(content) && content.type === 'text' ? str(content.text) : undefined;
}

/** Replaces a reply's text with a whole-message update's text, keeping its tools. */
export function replaceText(reply: ChatMessage, text: string): ChatMessage {
  const parts = partsOf(reply).filter((part) => part.kind !== 'text');
  const next: ChatMessagePart[] = text ? [...parts, { kind: 'text', text }] : parts;
  return { ...reply, parts: next, content: textOfParts(next) };
}

function toToolStatus(status: unknown): ToolExecution['status'] | undefined {
  if (status === 'completed') return 'completed';
  if (status === 'failed') return 'failed';
  if (status === 'pending' || status === 'in_progress') return 'running';
  return undefined;
}

/** The reply new agent output belongs to: the last agent message, unless it is finished. */
export function openReplyIndex(messages: readonly ChatMessage[]): number {
  const last = messages[messages.length - 1];
  const isOpen =
    last?.role === 'agent' &&
    !last.isComplete &&
    (!last.actionCard || last.actionCard.status === 'pending') &&
    (!last.elicitation || last.elicitation.status === 'pending');
  return isOpen ? messages.length - 1 : -1;
}

/** Applies `change` to the open reply, creating one when needed. */
export function withOpenReply(
  messages: readonly ChatMessage[],
  ctx: AcpReducerContext,
  change: (reply: ChatMessage) => ChatMessage,
): ChatMessage[] {
  const index = openReplyIndex(messages);
  if (index >= 0) {
    return messages.map((m, i) => (i === index ? change(m) : m));
  }
  const fresh: ChatMessage = { id: ctx.createId('msg'), role: 'agent', content: '', ...messageTime(ctx) };
  return [...messages, change(fresh)];
}

/** The reply's text parts joined by a blank line, the way `content` holds them. */
function textOfParts(parts: readonly ChatMessagePart[]): string {
  return parts
    .filter((part): part is Extract<ChatMessagePart, { kind: 'text' }> => part.kind === 'text')
    .map((part) => part.text)
    .join('\n\n');
}

/** A reply's parts, treating a message saved before parts as its tools, then its text. */
export function partsOf(reply: ChatMessage): ChatMessagePart[] {
  if (reply.parts?.length) return reply.parts;
  const parts: ChatMessagePart[] = [];
  if (reply.tools?.length) parts.push({ kind: 'tools', toolIds: reply.tools.map((tool) => tool.id) });
  if (reply.content) parts.push({ kind: 'text', text: reply.content });
  return parts;
}

/** Appends a text chunk; a chunk after tools starts a new text part. */
export function appendText(reply: ChatMessage, chunk: string): ChatMessage {
  const parts = partsOf(reply);
  const last = parts[parts.length - 1];
  const next: ChatMessagePart[] =
    last?.kind === 'text'
      ? [...parts.slice(0, -1), { kind: 'text', text: last.text + chunk }]
      : [...parts, { kind: 'text', text: chunk }];
  return { ...reply, parts: next, content: textOfParts(next) };
}

/** Appends a tool call to the reply and to the open tools part, or starts one. */
export function appendTool(reply: ChatMessage, tool: ToolExecution): ChatMessage {
  const parts = partsOf(reply);
  const last = parts[parts.length - 1];
  const next: ChatMessagePart[] =
    last?.kind === 'tools'
      ? [...parts.slice(0, -1), { kind: 'tools', toolIds: [...last.toolIds, tool.id] }]
      : [...parts, { kind: 'tools', toolIds: [tool.id] }];
  return { ...reply, tools: [...(reply.tools ?? []), tool], parts: next };
}

/** Tool output is kept in memory and in the saved transcript, so it is bounded. */
const MAX_TOOL_TEXT = 50_000;
const MAX_DIFF_TEXT = 200_000;
const TRUNCATED_MARK = '… earlier output not shown\n';

/** The end of the output matters most (the result, the error), so that is what is kept. */
function boundedText(text: string): string {
  return text.length <= MAX_TOOL_TEXT ? text : TRUNCATED_MARK + text.slice(text.length - MAX_TOOL_TEXT);
}

interface V2Change {
  operation?: string;
  path: string;
  oldPath?: string;
  fileType?: string;
}

function v2ChangesOf(item: Json): V2Change[] {
  if (!Array.isArray(item.changes)) return [];
  return item.changes.flatMap((raw): V2Change[] => {
    if (!isObject(raw)) return [];
    const path = str(raw.path);
    if (!path) return [];
    const operation = str(raw.operation)?.trim() || undefined;
    const oldPath = str(raw.oldPath)?.trim() || undefined;
    const fileType = str(raw.fileType)?.trim() || undefined;
    return [
      {
        path,
        ...(operation ? { operation } : {}),
        ...(oldPath ? { oldPath } : {}),
        ...(fileType ? { fileType } : {}),
      },
    ];
  });
}

/**
 * ACP v2 diffs: `changes` is authoritative for the file rows and `patch.text`
 * (git_patch) supplies the lines where it is usable. A patch-less or oversized
 * diff still names each file.
 */
const stripGitPrefix = (path: string) => (path.startsWith('a/') || path.startsWith('b/') ? path.slice(2) : path);

function exactDiffPath(sectionPath: string | undefined, target: string): boolean {
  return sectionPath === target || (sectionPath !== undefined && stripGitPrefix(sectionPath) === target);
}

function suffixDiffPath(sectionPath: string | undefined, target: string): boolean {
  if (!sectionPath || !target.startsWith('/')) return false;
  const stripped = stripGitPrefix(sectionPath);
  return stripped !== '' && target.endsWith(`/${stripped}`);
}

function sectionMatchesChange(
  section: { path?: string; oldPath?: string },
  change: V2Change,
  matches: (sectionPath: string | undefined, target: string) => boolean,
): boolean {
  if (matches(section.path, change.path)) return true;
  return (
    change.oldPath !== undefined &&
    (matches(section.path, change.oldPath) || matches(section.oldPath, change.oldPath))
  );
}

function v2DiffDetails(item: Json): ToolDetail[] {
  const changes = v2ChangesOf(item);
  if (changes.length === 0) return [];
  const patch = isObject(item.patch) ? item.patch : undefined;
  const patchText = str(patch?.text);
  const sections =
    patch && str(patch.format) === 'git_patch' && patchText && patchText.length <= MAX_DIFF_TEXT
      ? parseGitPatch(patchText)
      : [];
  const used = new Set<number>();
  const assigned: (number | undefined)[] = changes.map(() => undefined);
  // Exact and prefix-stripped paths first, then a unique absolute-path suffix match for conventional a/ b/ patches.
  for (const matches of [exactDiffPath, suffixDiffPath]) {
    changes.forEach((change, changeIndex) => {
      if (assigned[changeIndex] !== undefined) return;
      const matching = sections.findIndex(
        (section, index) => !used.has(index) && sectionMatchesChange(section, change, matches),
      );
      if (matching < 0) return;
      used.add(matching);
      assigned[changeIndex] = matching;
    });
  }
  return changes.map((change, changeIndex): ToolDetail => {
    const matching = assigned[changeIndex];
    const section = matching === undefined ? undefined : sections[matching];
    if (section && section.rows.length > 0) {
      return {
        kind: 'diff',
        path: change.path,
        isNewFile: change.operation === 'add' || section.isNew,
        rows: section.rows,
        ...(change.operation ? { operation: change.operation } : {}),
        ...(change.oldPath ? { oldPath: change.oldPath } : {}),
        ...(change.fileType ? { fileType: change.fileType } : {}),
      };
    }
    return {
      kind: 'changed',
      path: change.path,
      ...(change.operation === 'add' ? { isNewFile: true } : {}),
      ...(change.operation ? { operation: change.operation } : {}),
      ...(change.oldPath ? { oldPath: change.oldPath } : {}),
      ...(change.fileType ? { fileType: change.fileType } : {}),
    };
  });
}

/** Diffs and text output from a tool's `content`; display terminals are read separately. */
export function toDetails(content: unknown): ToolDetail[] | undefined {
  if (!Array.isArray(content)) return undefined;
  return content.filter(isObject).flatMap((item): ToolDetail[] => {
    if (item.type === 'diff') {
      if (Array.isArray(item.changes)) return v2DiffDetails(item);
      const path = str(item.path);
      const newText = str(item.newText);
      if (!path || newText === undefined) return [];
      const oldText = str(item.oldText) ?? null;
      if (newText.length + (oldText?.length ?? 0) > MAX_DIFF_TEXT) {
        return [{ kind: 'changed', path, ...(oldText === null ? { isNewFile: true } : {}) }];
      }
      return [diffDetail(path, oldText, newText)];
    }
    if (item.type === 'content') {
      const text = textOf(item.content);
      return text ? [{ kind: 'text', text: boundedText(text) }] : [];
    }
    return [];
  });
}

/**
 * The files a permission request's diffs would change, with the lines each adds and removes,
 * read through the same `toDetails` as a tool call's content. A diff too large to keep is still
 * listed, by its path alone: the largest edit is the one to see before allowing it. Undefined
 * when nothing is left to list.
 */
export function editsOf(content: unknown): ActionCard['edits'] {
  const edits = (toDetails(content) ?? []).flatMap((detail): NonNullable<ActionCard['edits']> => {
    if (detail.kind === 'changed') return [{ path: detail.path }];
    if (detail.kind !== 'diff') return [];
    const { added, removed } = countChanges(detail.rows);
    return [{ path: detail.path, added, removed }];
  });
  return edits.length > 0 ? edits : undefined;
}

/** The longest command kept, in the transcript and on screen. */
export const MAX_COMMAND_LENGTH = 2000;

const quotedArg = (arg: string) => (/\s/.test(arg) ? `"${arg}"` : arg);

/** The command in a tool's input, as a string or an argument list, under the names agents use. */
export function commandOf(rawInput: unknown): string | undefined {
  if (!isObject(rawInput)) return undefined;
  const raw = rawInput.command ?? rawInput.cmd;
  const command = Array.isArray(raw) && raw.every((arg) => typeof arg === 'string') ? raw.map(quotedArg).join(' ') : str(raw);
  if (!command) return undefined;
  return command.length > MAX_COMMAND_LENGTH ? `${command.slice(0, MAX_COMMAND_LENGTH - 1)}…` : command;
}

export function toLocations(locations: unknown): string[] | undefined {
  if (!Array.isArray(locations)) return undefined;
  return locations.filter(isObject).flatMap((location) => {
    const path = str(location.path);
    if (!path) return [];
    return [typeof location.line === 'number' ? `${path}:${location.line}` : path];
  });
}

/** The tool's own name from the adapter's metadata: Claude nests it, Qwen sends it at the top. */
export function providerToolNameOf(meta: unknown): string | undefined {
  if (!isObject(meta)) return undefined;
  const claude = isObject(meta.claudeCode) ? str(meta.claudeCode.toolName) : undefined;
  return claude ?? str(meta.toolName);
}

function addToolCall(messages: readonly ChatMessage[], update: Json, ctx: AcpReducerContext): ChatMessage[] {
  const id = str(update.toolCallId);
  if (!id) return [...messages];
  const tool: ToolExecution = {
    id,
    name: str(update.title) ?? 'Tool',
    status: toToolStatus(update.status) ?? 'running',
    kind: str(update.kind),
    providerToolName: providerToolNameOf(update._meta),
    startedAt: ctx.now,
    details: toDetails(update.content),
    locations: toLocations(update.locations),
    command: commandOf(update.rawInput),
  };
  const parentId = parentToolIdOf(update._meta);
  const agentType = agentTypeOf(update._meta);
  return (
    filedInTurn(messages, parentId, (reply, id) => withChildTool(reply, id, tool, agentType)) ??
    withOpenReply(messages, ctx, (reply) => appendTool(reply, tool))
  );
}

/**
 * Files a subagent's update in the reply of this turn that holds its parent tool call, or returns
 * undefined when none does. The open reply is not enough: an answered permission request closes
 * its reply, and what the subagent does next would otherwise read as the agent's own.
 */
function filedInTurn(
  messages: readonly ChatMessage[],
  parentId: string | undefined,
  file: (reply: ChatMessage, parentId: string) => ChatMessage | undefined,
): ChatMessage[] | undefined {
  if (parentId === undefined) return undefined;
  for (const index of runningTurnReplyIndexes(messages)) {
    const filed = file(messages[index], parentId);
    if (filed) return messages.map((other, i) => (i === index ? filed : other));
  }
  return undefined;
}

/**
 * The replies of the turn that runs now, newest first. The turn began with the user's message,
 * and a finished reply belongs to an earlier one: `closeTurn` marks the turn's last reply complete.
 */
export function runningTurnReplyIndexes(messages: readonly ChatMessage[]): number[] {
  const indexes: number[] = [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    // A compaction divider, note, terminal or session-directed message is not a reply: the turn's replies go on before it.
    if (message.compaction || message.note || message.terminal || message.sessionMessage) continue;
    if (message.role !== 'agent' || message.isComplete) break;
    indexes.push(index);
  }
  return indexes;
}

/** Applies a tool_call_update: fields it carries replace the old ones (content as a whole), the rest stay. */
function updateToolCall(messages: readonly ChatMessage[], update: Json): ChatMessage[] {
  const id = str(update.toolCallId);
  const status = toToolStatus(update.status);
  const title = str(update.title);
  const details = toDetails(update.content);
  const locations = toLocations(update.locations);
  const command = commandOf(update.rawInput);
  const providerToolName = providerToolNameOf(update._meta);
  return messages.map((message) => {
    if (!message.tools?.some((t) => t.id === id)) return message;
    return {
      ...message,
      tools: message.tools.map((tool) =>
        tool.id === id
          ? {
              ...tool,
              status: status ?? tool.status,
              name: title ?? tool.name,
              providerToolName: providerToolName ?? tool.providerToolName,
              // An update with nothing in them does not unname what the tool touched.
              details: details?.length ? details : tool.details,
              locations: locations?.length ? locations : tool.locations,
              command: command ?? tool.command,
            }
          : tool,
      ),
    };
  });
}

function toPlan(entries: unknown): PlanEntry[] {
  if (!Array.isArray(entries)) return [];
  return entries.filter(isObject).flatMap((entry) => {
    const content = str(entry.content);
    const status = entry.status;
    if (!content || (status !== 'pending' && status !== 'in_progress' && status !== 'completed')) return [];
    return [{ content, status, priority: str(entry.priority) }];
  });
}

/** A compaction's row: the agent's id for it, and what it last said about it. */
type CompactionMark = {
  messageId: string;
  status?: 'in_progress' | 'completed' | 'failed' | 'cancelled';
  summary?: string;
  error?: string;
};

const COMPACTION_STATUSES = ['in_progress', 'completed', 'failed', 'cancelled'] as const;

/** A failed compaction's error is shown as one line, never the provider's whole body. */
const MAX_COMPACTION_ERROR_CHARS = 500;

const hasKey = (update: Json, key: string) => Object.prototype.hasOwnProperty.call(update, key);

/**
 * The message id of an OpenCode compaction that has finished. OpenCode reports
 * compaction as an extension on `session_info_update`, not as an ACP update of
 * its own: `_meta["opencode/compaction"]` with `status` started then completed.
 * A slash command ends the turn with no reply, so without this the chat would
 * say the agent sent nothing.
 */
function completedCompactionOf(update: Json): string | undefined {
  if (update.sessionUpdate !== 'session_info_update') return undefined;
  const meta = update._meta;
  if (!isObject(meta)) return undefined;
  const compaction = meta['opencode/compaction'];
  if (!isObject(compaction) || compaction.status !== 'completed') return undefined;
  const messageId = str(compaction.messageId);
  return messageId && messageId.length <= 200 ? messageId : undefined;
}

/**
 * The fields a `compaction_update` patches. Omitted means unchanged, `null`
 * clears summary/error and resets status to in_progress, a concrete value
 * replaces; v2 sends these without any capability.
 */
interface CompactionPatch {
  messageId: string;
  status?: CompactionMark['status'];
  summary?: string | null;
  error?: string | null;
}

/** Whether an update marks a compaction as completed in either ACP version. */
export function isCompactionCompleted(update: unknown): boolean {
  if (!isObject(update)) return false;
  if (completedCompactionOf(update) !== undefined) return true;
  return update.sessionUpdate === 'compaction_update' && update.status === 'completed';
}

function compactionPatchOf(update: Json): CompactionPatch | undefined {
  if (update.sessionUpdate !== 'compaction_update') return undefined;
  const messageId = str(update.compactionId);
  if (!messageId || messageId.length > 200) return undefined;
  const patch: CompactionPatch = { messageId };
  if (hasKey(update, 'status')) {
    if (update.status === null) {
      patch.status = 'in_progress';
    } else if (COMPACTION_STATUSES.includes(update.status as (typeof COMPACTION_STATUSES)[number])) {
      patch.status = update.status as CompactionMark['status'];
    }
  }
  if (hasKey(update, 'summary')) {
    if (update.summary === null) {
      patch.summary = null;
    } else {
      const summary = textOfBlocks(update.summary);
      if (summary !== undefined) patch.summary = summary;
    }
  }
  if (hasKey(update, 'error')) {
    if (update.error === null) {
      patch.error = null;
    } else {
      const error = str(update.error);
      if (error !== undefined) patch.error = error.slice(0, MAX_COMPACTION_ERROR_CHARS);
    }
  }
  return patch;
}

/** The notice a v2 `notice` update carries, as Zorvo's own note row. */
function noticeOf(update: Json): ChatMessage['note'] | undefined {
  if (update.sessionUpdate !== 'notice') return undefined;
  const severity = str(update.severity);
  const title = str(update.title)?.trim();
  if (!severity || !title) return undefined;
  const rawDescription = update.description === undefined || update.description === null ? undefined : str(update.description);
  if (update.description !== undefined && update.description !== null && rawDescription === undefined) return undefined;
  const description = rawDescription?.trim();
  const text = escapeVisible([title.slice(0, 200), description?.slice(0, 500)].filter(Boolean).join(': '));
  return {
    key: `notice:${severity.slice(0, 40)}:${title.slice(0, 200)}:${description?.slice(0, 500) ?? ''}`,
    text,
    ...(severity === 'warning' || severity === 'error' ? { tone: 'warning' as const } : {}),
  };
}

/** A streamed piece of a compaction's summary. */
function compactionChunkOf(update: Json): { messageId: string; text: string } | undefined {
  if (update.sessionUpdate !== 'compaction_summary_chunk') return undefined;
  const messageId = str(update.compactionId);
  const text = textOf(update.content);
  return messageId && messageId.length <= 200 && text ? { messageId, text } : undefined;
}

/** The text of a list of content blocks, when it holds any. */
function textOfBlocks(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const text = value
    .flatMap((block) => (isObject(block) && block.type === 'text' ? [str(block.text) ?? ''] : []))
    .join('');
  return text.trim() ? text : undefined;
}

/**
 * Marks where the agent compacted its context with a row of its own, so the
 * divider stays where it happened. A replay carries the same message id, so a
 * compaction is shown once; a later update fills in its status and summary.
 */
function withCompactionRow(messages: ChatMessage[], mark: CompactionMark, ctx: AcpReducerContext): ChatMessage[] {
  const index = messages.findIndex((message) => message.compaction?.messageId === mark.messageId);
  if (index >= 0) {
    return messages.map((message, i) =>
      i === index ? { ...message, compaction: { ...message.compaction, ...mark } } : message,
    );
  }
  return [
    ...messages,
    { id: ctx.createId('msg'), role: 'agent', content: '', ...messageTime(ctx), isComplete: true, compaction: mark },
  ];
}

function withCompactionPatch(messages: ChatMessage[], patch: CompactionPatch, ctx: AcpReducerContext): ChatMessage[] {
  const index = messages.findIndex((message) => message.compaction?.messageId === patch.messageId);
  if (index < 0) {
    const compaction: CompactionMark = {
      messageId: patch.messageId,
      status: patch.status ?? 'in_progress',
      ...(typeof patch.summary === 'string' && patch.summary ? { summary: patch.summary } : {}),
      ...(typeof patch.error === 'string' && patch.error ? { error: patch.error } : {}),
    };
    return [
      ...messages,
      { id: ctx.createId('msg'), role: 'agent', content: '', ...messageTime(ctx), isComplete: true, compaction },
    ];
  }
  return messages.map((message, i) => {
    if (i !== index || !message.compaction) return message;
    const next: CompactionMark = { ...message.compaction };
    if (patch.status !== undefined) next.status = patch.status;
    if (patch.summary !== undefined) {
      if (patch.summary === null) delete next.summary;
      else next.summary = patch.summary;
    }
    if (patch.error !== undefined) {
      if (patch.error === null) delete next.error;
      else next.error = patch.error;
    }
    return { ...message, compaction: next };
  });
}

/** Adds a streamed piece of the summary to its compaction row, opening one if it comes first. */
function withCompactionSummary(
  messages: ChatMessage[],
  messageId: string,
  text: string,
  ctx: AcpReducerContext,
): ChatMessage[] {
  const index = messages.findIndex((message) => message.compaction?.messageId === messageId);
  if (index < 0) return withCompactionRow(messages, { messageId, status: 'in_progress', summary: text }, ctx);
  return messages.map((message, i) => {
    if (i !== index || !message.compaction) return message;
    return {
      ...message,
      compaction: { ...message.compaction, summary: `${message.compaction.summary ?? ''}${text}` },
    };
  });
}

/** The goal line an OpenCode goal update says, or undefined when it says nothing usable. */
function openCodeGoalNote(goal: unknown): ChatMessage['note'] | undefined {
  if (goal === null) return { key: 'goal:cleared', text: 'Goal cleared' };
  if (!isObject(goal)) return undefined;
  const id = str(goal.id);
  const objective = str(goal.objective);
  if (!id || !objective) return undefined;
  const status = str(goal.status) ?? 'active';
  const rounds = typeof goal.rounds === 'number' ? goal.rounds : undefined;
  const maxRounds = typeof goal.maxRounds === 'number' ? goal.maxRounds : undefined;
  const name = escapeVisible(objective.trim().slice(0, 160));
  const round = rounds !== undefined && maxRounds ? ` (round ${rounds}/${maxRounds})` : '';
  const word =
    status === 'paused' ? 'Goal paused' : status === 'complete' || status === 'achieved' ? 'Goal achieved' : status === 'blocked' ? 'Goal blocked' : 'Goal';
  const updated = typeof goal.updatedAt === 'number' ? goal.updatedAt : 0;
  return { key: `goal:${id}:${status}:${rounds ?? ''}:${updated}`, text: `${word}: ${name}${round}` };
}

/** The goal line Qwen's snapshot and projected card say, or undefined when they say nothing. */
function qwenGoalNote(state: unknown, card: unknown): ChatMessage['note'] | undefined {
  const goal = isObject(state) ? state.goal : undefined;
  const objective = isObject(goal) ? str(goal.objective) : undefined;
  const kind = isObject(card) ? str(card.kind) : undefined;
  if (kind === 'cleared') return { key: 'goal:cleared', text: 'Goal cleared' };
  if (!objective) return undefined;
  const name = escapeVisible(objective.trim().slice(0, 160));
  const word =
    kind === 'achieved'
      ? 'Goal achieved'
      : kind === 'paused'
        ? 'Goal paused'
        : kind === 'blocked' || kind === 'usage_limited'
          ? 'Goal blocked'
          : 'Goal';
  const id = isObject(goal) ? str(goal.goalId) : undefined;
  const revision = isObject(goal) && typeof goal.revision === 'number' ? goal.revision : undefined;
  // Without an id or revision two different goals would share a key and collapse into one row.
  if (!id && revision === undefined) return undefined;
  return { key: `goal:${id ?? ''}:${revision ?? ''}:${kind ?? ''}`, text: `${word}: ${name}` };
}

/**
 * The note an update carries in its `_meta`, for the agents that report state changes
 * that are not a message: OpenCode's goal, Qwen's goal and stop hooks. Empty chunks
 * carry these, so they are read before the empty-chunk rule drops them.
 */
export function noteOf(update: Json): ChatMessage['note'] | undefined {
  const meta = update._meta;
  if (!isObject(meta)) return undefined;
  if ('opencode/goal' in meta) return openCodeGoalNote(meta['opencode/goal']);
  if (isObject(meta.goalState) || isObject(meta.goalStatus)) {
    return qwenGoalNote(meta.goalState, meta.goalStatus);
  }
  if (meta.source === 'stop_hook_notice') {
    const reason = str(meta.stopReason);
    return reason
      ? { key: `stop-hook:${reason.slice(0, 80)}`, text: `Turn stopped by a hook: ${escapeVisible(reason.slice(0, 200))}` }
      : { key: 'stop-hook', text: 'Turn stopped by a hook.' };
  }
  const loop = meta.stopHookLoop;
  if (isObject(loop)) {
    const count = typeof loop.iterationCount === 'number' ? loop.iterationCount : undefined;
    const reasons = Array.isArray(loop.reasons)
      ? loop.reasons.filter((reason): reason is string => typeof reason === 'string').join(', ')
      : '';
    if (count === undefined && !reasons) return undefined;
    return {
      key: `stop-hook-loop:${count ?? ''}:${reasons.slice(0, 80)}`,
      text: `The stop hook ended the turn${count === undefined ? '' : ` after ${count} rounds`}${
        reasons ? `: ${escapeVisible(reasons.slice(0, 200))}` : ''
      }.`,
    };
  }
  return undefined;
}

/**
 * Shows a note as Zorvo's own row, once. A note that arrives after the turn ended
 * explains the silence, so it also takes back the empty-command mark.
 */
export function withNote(messages: ChatMessage[], note: NonNullable<ChatMessage['note']>, ctx: AcpReducerContext): ChatMessage[] {
  if (messages.some((message) => message.note?.key === note.key)) return messages;
  const cleared = messages.map((message) => {
    if (!message.emptyCommandReply) return message;
    const { emptyCommandReply: _cleared, ...rest } = message;
    return rest as ChatMessage;
  });
  return [
    ...cleared,
    { id: ctx.createId('msg'), role: 'agent', content: '', ...messageTime(ctx), isComplete: true, note },
  ];
}

/** Applies one `session/update` payload. Unknown or malformed updates leave `messages` as is. */
export function applyAcpUpdate(
  messages: ChatMessage[],
  update: unknown,
  ctx: AcpReducerContext,
): ChatMessage[] {
  if (!isObject(update)) return messages;
  switch (update.sessionUpdate) {
    case 'agent_message_chunk': {
      // Agents send stray empty chunks (Qwen Code does after a turn); they must not open a blank reply.
      // Some carry a goal or a stop-hook note in `_meta`, which is read before the chunk is dropped.
      const chunk = textOf(update.content);
      if (!chunk) {
        const note = noteOf(update);
        return note ? withNote(messages, note, ctx) : messages;
      }
      return (
        filedInTurn(messages, parentToolIdOf(update._meta), (reply, id) => withChildText(reply, id, chunk)) ??
        withOpenReply(messages, ctx, (reply) => appendText(reply, chunk))
      );
    }
    case 'agent_thought_chunk': {
      const chunk = textOf(update.content);
      if (!chunk) return messages;
      return (
        filedInTurn(messages, parentToolIdOf(update._meta), (reply, id) => withChildThought(reply, id, chunk)) ??
        withOpenReply(messages, ctx, (reply) => ({ ...reply, thinking: (reply.thinking ?? '') + chunk }))
      );
    }
    case 'tool_call':
      return addToolCall(messages, update, ctx);
    case 'tool_call_update': {
      const id = str(update.toolCallId);
      const exists = id !== undefined && messages.some((message) => message.tools?.some((tool) => tool.id === id));
      return exists ? updateToolCall(messages, update) : messages;
    }
    case 'plan':
      return withOpenReply(messages, ctx, (reply) => ({ ...reply, plan: toPlan(update.entries) }));
    case 'session_info_update': {
      const messageId = completedCompactionOf(update);
      if (messageId) return withCompactionRow(messages, { messageId, status: 'completed' }, ctx);
      // OpenCode reports its goal on this update type too, with no title.
      const note = noteOf(update);
      return note ? withNote(messages, note, ctx) : messages;
    }
    case 'compaction_update': {
      const patch = compactionPatchOf(update);
      return patch ? withCompactionPatch(messages, patch, ctx) : messages;
    }
    case 'compaction_summary_chunk': {
      const chunk = compactionChunkOf(update);
      return chunk ? withCompactionSummary(messages, chunk.messageId, chunk.text, ctx) : messages;
    }
    case 'notice': {
      const note = noticeOf(update);
      return note ? withNote(messages, note, ctx) : messages;
    }
    default:
      return messages;
  }
}

/** What a replayed user block shows: its text, or the file name of a block that has a URI. */
function replayContentOf(content: unknown): string | undefined {
  const text = textOf(content);
  if (text !== undefined) return text;
  const uri = isObject(content) ? str(content.uri) : undefined;
  return uri ? fileNameOf(uri) : undefined;
}

/**
 * Applies one `session/update` from a `session/load` replay. A user chunk ends
 * the agent's open reply and starts (or continues) the user's message; every
 * other update goes to the normal reducer.
 */
export function applyReplayUpdate(
  messages: ChatMessage[],
  update: unknown,
  ctx: AcpReducerContext,
): ChatMessage[] {
  // A replay carries no per-message time, so nothing it adds gets one.
  const replayCtx: AcpReducerContext = { ...ctx, hasKnownTime: false };
  if (!isObject(update) || update.sessionUpdate !== 'user_message_chunk') {
    return applyAcpUpdate(messages, update, replayCtx);
  }
  const chunk = replayContentOf(update.content);
  if (!chunk) return messages;
  const messageId = str(update.messageId);
  const lastIndex = messages.length - 1;
  const last = messages[lastIndex];
  // Chunks the agent gave a messageId continue that message; without one, adjacent chunks do.
  if (last?.role === 'user' && last.replayId === messageId) {
    return messages.map((m, i) => (i === lastIndex ? { ...m, content: m.content + chunk } : m));
  }
  const closed = messages.map((m, i) =>
    i === lastIndex && m.role === 'agent' && !m.isComplete ? { ...m, isComplete: true } : m,
  );
  return [
    ...closed,
    {
      id: ctx.createId('msg'),
      role: 'user',
      content: chunk,
      ...messageTime(replayCtx),
      ...(messageId === undefined ? {} : { replayId: messageId }),
    },
  ];
}

function toChoices(options: unknown): PermissionChoice[] {
  if (!Array.isArray(options)) return [];
  return options.filter(isObject).flatMap((option) => {
    const optionId = str(option.optionId);
    const name = str(option.name);
    return optionId && name ? [{ optionId, name, kind: str(option.kind) ?? 'allow_once' }] : [];
  });
}

/** Shows an agent's permission request as an action card on the current reply. */
export function applyPermissionRequest(
  messages: ChatMessage[],
  payload: PermissionRequestPayload,
  ctx: AcpReducerContext,
): ChatMessage[] {
  // Only an unanswered request can be a duplicate. V2 background requests
  // may still be pending after a new prompt. IDs can be reused after a reply.
  const v2 = payload.protocol === 'v2';
  const duplicate = v2
    ? messages.some(({ actionCard }) => isPendingRequest(actionCard) && actionCard.requestId === payload.requestId)
    : pendingCardsInTurn(messages).some((card) => card.requestId === payload.requestId);
  if (duplicate) return messages;
  const toolCall = isObject(payload.toolCall) ? payload.toolCall : {};
  const rawInput = isObject(toolCall.rawInput) ? toolCall.rawInput : {};
  const toolTitle = str(toolCall.title);
  const title = str(payload.title)?.trim() || toolTitle || 'The agent asks for permission';
  const description = str(payload.description)?.trim();
  const cwd = str(rawInput.cwd);
  const prompt = [title, description, toolTitle !== title ? toolTitle : undefined, cwd ? `Working folder: ${cwd}` : undefined]
    .filter((line): line is string => Boolean(line))
    .join('\n\n');
  // Qwen Code's ask_user_question: a request that does not parse stays a plain card.
  const questions = parseUserQuestions(toolCall);
  const edits = editsOf(toolCall.content);
  const card: ActionCard = {
    id: ctx.createId('act'),
    sessionId: ctx.sessionId,
    title: 'Permission requested',
    prompt,
    commandSnippet: str(rawInput.command),
    toolName: str(toolCall.kind),
    status: 'pending',
    timestamp: ctx.now,
    options: toChoices(payload.options),
    requestId: payload.requestId,
    ...(v2 ? { permissionProtocol: 'v2' as const } : {}),
    ...(str(payload.childSessionId) ? { childSessionId: payload.childSessionId } : {}),
    ...(typeof toolCall.toolCallId === 'string' ? { toolCallId: toolCall.toolCallId } : {}),
    ...(questions ? { questions } : {}),
    ...(edits ? { edits } : {}),
  };
  return withCardOnReply(messages, card, ctx);
}

/**
 * Puts `card` on the agent's open reply, or on a new agent message when there
 * is none. A reply holds one card: a second one while the first waits gets its
 * own message.
 */
export function withCardOnReply(messages: ChatMessage[], card: ActionCard, ctx: AcpReducerContext): ChatMessage[] {
  const withCard = (reply: ChatMessage) => ({ ...reply, actionCard: card });
  const open = messages[openReplyIndex(messages)];
  if (open?.actionCard) {
    return [...messages, withCard({ id: ctx.createId('msg'), role: 'agent', content: '', ...messageTime(ctx) })];
  }
  return withOpenReply(messages, ctx, withCard);
}

const isPendingRequest = (card: ActionCard | undefined): card is ActionCard =>
  card?.status === 'pending' && card.requestId !== undefined;

/**
 * The unanswered cards of the current turn (after the last user message),
 * oldest first. Use this for actions restricted to the current turn.
 */
export function pendingCardsInTurn(messages: readonly ChatMessage[]): ActionCard[] {
  const cards: ActionCard[] = [];
  for (let i = messages.length - 1; i >= 0 && messages[i].role !== 'user'; i--) {
    const card = messages[i].actionCard;
    if (isPendingRequest(card)) cards.unshift(card);
  }
  return cards;
}

/** V1 permissions belong to a busy turn. V2 permissions can outlive it. */
export function pendingPermission(messages: readonly ChatMessage[], busy = true): ActionCard | null {
  let inTurn = busy;
  for (let i = messages.length - 1; i >= 0; i--) {
    const { role, actionCard } = messages[i];
    if (role === 'user') inTurn = false;
    if (isPendingRequest(actionCard) && (inTurn || actionCard.permissionProtocol === 'v2')) return actionCard;
  }
  return null;
}

export function isAwaitingPermission(messages: readonly ChatMessage[], busy = true): boolean {
  return pendingPermission(messages, busy) !== null;
}

/**
 * Marks every permission request still waiting as unanswered, in any turn:
 * its agent is gone (the app restarted, or the agent ended), so no answer can
 * reach it. With `cardId`, only that card: Stop answered it as cancelled.
 * Returns the same list when none waits.
 */
export function settlePermissionCards(messages: ChatMessage[], cardId?: string): ChatMessage[] {
  const isSettled = (card: ChatMessage['actionCard']) =>
    card?.status === 'pending' && (cardId === undefined || card.id === cardId);
  if (!messages.some((message) => isSettled(message.actionCard))) return messages;
  return messages.map((message) => {
    const card = message.actionCard;
    if (!card || !isSettled(card)) return message;
    return { ...message, actionCard: { ...card, status: 'rejected' as const, chosenOptionId: undefined } };
  });
}

/** Settles the waiting permission card the agent cancelled with `$/cancel_request`. */
export function cancelPermissionRequest(
  messages: ChatMessage[],
  requestId: string | number,
): ChatMessage[] {
  const matches = (card: ActionCard | undefined) =>
    isPendingRequest(card) && card.requestId === requestId;
  if (!messages.some((message) => matches(message.actionCard))) return messages;
  return messages.map((message) => {
    const card = message.actionCard;
    if (!matches(card) || !card) return message;
    return { ...message, actionCard: { ...card, status: 'rejected' as const, chosenOptionId: undefined } };
  });
}

/** Records the option the user picked on a permission card. */
export function resolvePermissionCard(
  messages: ChatMessage[],
  cardId: string,
  optionId: string,
): ChatMessage[] {
  return messages.map((message) => {
    const card = message.actionCard;
    if (card?.id !== cardId) return message;
    const kind = card.options?.find((o) => o.optionId === optionId)?.kind ?? '';
    const status: ActionCard['status'] = kind.startsWith('reject') ? 'rejected' : 'approved';
    return { ...message, actionCard: { ...card, status, chosenOptionId: optionId } };
  });
}

/** Puts an answered card back to pending, e.g. when the answer never reached the agent. */
export function reopenPermissionCard(messages: ChatMessage[], cardId: string): ChatMessage[] {
  return messages.map((message) => {
    const card = message.actionCard;
    if (card?.id !== cardId) return message;
    return { ...message, actionCard: { ...card, status: 'pending', chosenOptionId: undefined } };
  });
}

/**
 * A mode change after a request was made: the agent had already asked, so the
 * waiting card is still the right one to answer. Marking it says why it did
 * not go away. Only the cards in `askedBefore` (waiting when the change was
 * sent) are marked: one asked while the change was in flight is in the new
 * mode. A card already answered is left alone.
 */
export function noteModeChange(messages: ChatMessage[], askedBefore: ReadonlySet<string>): ChatMessage[] {
  let changed = false;
  const next = messages.map((message) => {
    const card = message.actionCard;
    if (card?.status !== 'pending' || card.modeChanged || !askedBefore.has(card.id)) return message;
    changed = true;
    return { ...message, actionCard: { ...card, modeChanged: true } };
  });
  return changed ? next : messages;
}

/**
 * Tools still running when an imported turn ended: a replay carries no terminal
 * update for a tool that was running when the agent stopped, so the tool never
 * reported success and is shown as failed rather than running forever.
 */
function settleTools(tools: ToolExecution[] | undefined): ToolExecution[] | undefined {
  if (!tools?.some((tool) => tool.status === 'running')) return tools;
  return tools.map((tool) => (tool.status === 'running' ? { ...tool, status: 'failed' } : tool));
}

/**
 * Ends the agent's turn. A v2 foreground idle does not settle pending
 * permission requests. Only their own cancellation, answer or exit does.
 *
 * Tools still running keep their real state: a live turn can end while one is
 * genuinely running (the user stopped it, or it runs in the background).
 * `stopReason` `end_turn` marks the last reply `endedNormally`.
 */
export function closeTurn(
  messages: ChatMessage[],
  now: number = Date.now(),
  stopReason?: string,
  preservePendingPermissions = false,
): ChatMessage[] {
  const lastIndex = messages.length - 1;
  return messages.map((message, index) => {
    const card = !preservePendingPermissions && isPendingRequest(message.actionCard)
      ? { ...message.actionCard, status: 'rejected' as const }
      : message.actionCard;
    const isLastReply =
      index === lastIndex &&
      message.role === 'agent' &&
      !message.compaction &&
      !message.note &&
      !message.terminal &&
      !message.sessionMessage;
    if (card === message.actionCard && !isLastReply) return message;
    // The turn's end, once: a turn closed again (Stop, then its turn end) keeps the first time, and a
    // replayed reply, whose times are not known, gets none.
    const completedAt = isLastReply && message.hasKnownTime !== false ? (message.completedAt ?? now) : undefined;
    return {
      ...message,
      actionCard: card,
      ...(isLastReply ? { isComplete: true } : {}),
      // Only a turn that ended on its own gets a next-step box; Stop, a failure or an exit has its own notice.
      ...(isLastReply && stopReason === 'end_turn' ? { endedNormally: true as const } : {}),
      ...(completedAt === undefined ? {} : { completedAt }),
    };
  });
}

/**
 * Marks a slash-command user message when the agent ended the turn cleanly
 * with no reply, tool call or card after it, so the chat explains the silence.
 */
export function markEmptyCommandReply(messages: ChatMessage[], messageId: string): ChatMessage[] {
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'user' || last.id !== messageId || last.emptyCommandReply) return messages;
  return [...messages.slice(0, -1), { ...last, emptyCommandReply: true }];
}

/**
 * Ends a turn folded from a `session/load` replay: like `closeTurn`, and tools
 * the replay left running are settled as failed — nothing is running now.
 */
export function closeImportedTurn(messages: ChatMessage[]): ChatMessage[] {
  return closeTurn(messages).map((message) => {
    const tools = settleTools(message.tools);
    return tools === message.tools ? message : { ...message, tools };
  });
}
