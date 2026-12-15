import type { ChatMessage, PlanEntry, TerminalState, ToolExecution } from '../types';
import { fileNameOf } from './attachments';
import { patchMeta } from './acp-meta';
import { appendTerminalData, terminalSnapshot } from './terminal-output';
import {
  appendText,
  appendTool,
  applyAcpUpdate,
  commandOf,
  isObject,
  messageTime,
  noteOf,
  openReplyIndex,
  providerToolNameOf,
  replaceText,
  str,
  textOf,
  toDetails,
  toLocations,
  withNote,
  withOpenReply,
  type AcpReducerContext,
  type Json,
} from './acp-events';

/**
 * Native ACP v2 updates: entities are keyed by their type and agent-owned id,
 * whole-message updates replace or clear, chunks append, and `_meta` patches
 * by top-level key. Every value is untrusted and shape-checked.
 */

const has = (update: Json, key: string) => Object.prototype.hasOwnProperty.call(update, key);

function wholeText(content: unknown): string | undefined {
  if (content === null) return '';
  if (!Array.isArray(content)) return undefined;
  return content
    .flatMap((block) => {
      const text = textOf(block);
      return text === undefined ? [] : [text];
    })
    .join('');
}

function userContentText(content: unknown): string | undefined {
  if (content === null) return '';
  if (!Array.isArray(content)) return undefined;
  return content
    .flatMap((block) => {
      if (!isObject(block)) return [];
      const text = textOf(block);
      if (text !== undefined) return [text];
      const uri = str(block.uri) ?? (isObject(block.resource) ? str(block.resource.uri) : undefined);
      const name = uri ? fileNameOf(uri) : undefined;
      return name ? [name] : [];
    })
    .join('');
}

function userChunkText(content: unknown): string | undefined {
  const text = textOf(content);
  if (text !== undefined) return text;
  const uri = isObject(content)
    ? str(content.uri) ?? (isObject(content.resource) ? str(content.resource.uri) : undefined)
    : undefined;
  return uri ? fileNameOf(uri) : undefined;
}

function bindPending(message: ChatMessage, messageId: string): ChatMessage {
  const { acpPending: _pending, ...rest } = message;
  return { ...rest, acpMessageId: messageId };
}

function setMessageMeta(message: ChatMessage, meta: Record<string, unknown> | undefined): ChatMessage {
  const { acpMeta: _old, ...rest } = message;
  return meta === undefined ? (rest as ChatMessage) : { ...rest, acpMeta: meta };
}

function setThoughtMeta(message: ChatMessage, meta: Record<string, unknown> | undefined): ChatMessage {
  const { acpThoughtMeta: _old, ...rest } = message;
  return meta === undefined ? (rest as ChatMessage) : { ...rest, acpThoughtMeta: meta };
}

interface Found {
  messages: ChatMessage[];
  index: number;
  created: boolean;
  bound: boolean;
}

function ensureAgentMessage(messages: ChatMessage[], id: string, ctx: AcpReducerContext): Found {
  let index = messages.findIndex((m) => m.role === 'agent' && m.acpMessageId === id);
  if (index >= 0) return { messages, index, created: false, bound: false };
  index = messages.findIndex((m) => m.role === 'agent' && m.acpMessageId === undefined && m.acpThoughtId === id);
  if (index >= 0) {
    return {
      messages: messages.map((m, i) => (i === index ? { ...m, acpMessageId: id } : m)),
      index,
      created: false,
      bound: true,
    };
  }
  const fresh: ChatMessage = {
    id: ctx.createId('msg'),
    role: 'agent',
    content: '',
    ...messageTime(ctx),
    acpMessageId: id,
  };
  return { messages: [...messages, fresh], index: messages.length, created: true, bound: false };
}

function ensureThoughtMessage(messages: ChatMessage[], id: string, ctx: AcpReducerContext): Found {
  let index = messages.findIndex((m) => m.role === 'agent' && m.acpThoughtId === id);
  if (index >= 0) return { messages, index, created: false, bound: false };
  index = messages.findIndex((m) => m.role === 'agent' && m.acpMessageId === id);
  if (index >= 0) {
    return {
      messages: messages.map((m, i) => (i === index ? { ...m, acpThoughtId: id } : m)),
      index,
      created: false,
      bound: true,
    };
  }
  const fresh: ChatMessage = {
    id: ctx.createId('msg'),
    role: 'agent',
    content: '',
    ...messageTime(ctx),
    acpThoughtId: id,
  };
  return { messages: [...messages, fresh], index: messages.length, created: true, bound: false };
}

function lastPendingUserIndex(messages: readonly ChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === 'user' && message.acpPending === true && message.acpMessageId === undefined) return index;
  }
  return -1;
}

function ensureUserMessage(messages: ChatMessage[], id: string, ctx: AcpReducerContext): Found {
  let index = messages.findIndex((m) => m.role === 'user' && m.acpMessageId === id);
  if (index >= 0) return { messages, index, created: false, bound: false };
  index = lastPendingUserIndex(messages);
  if (index >= 0) {
    return {
      messages: messages.map((m, i) => (i === index ? bindPending(m, id) : m)),
      index,
      created: false,
      bound: true,
    };
  }
  const closed = messages.map((m, i) =>
    i === messages.length - 1 && m.role === 'agent' && !m.isComplete ? { ...m, isComplete: true } : m,
  );
  const fresh: ChatMessage = {
    id: ctx.createId('msg'),
    role: 'user',
    content: '',
    ...messageTime(ctx),
    acpMessageId: id,
  };
  return { messages: [...closed, fresh], index: closed.length, created: true, bound: false };
}

function upsertUserMessage(messages: ChatMessage[], update: Json, ctx: AcpReducerContext): ChatMessage[] {
  const id = str(update.messageId);
  if (!id) return messages;
  const found = ensureUserMessage(messages, id, ctx);
  let message = found.messages[found.index];
  if (has(update, 'content')) {
    const text = userContentText(update.content);
    if (text !== undefined && !message.acpOptimistic) {
      message = { ...message, content: text };
    }
  }
  if (has(update, '_meta')) message = setMessageMeta(message, patchMeta(message.acpMeta, update._meta));
  if (message === found.messages[found.index]) return found.messages;
  return found.messages.map((m, i) => (i === found.index ? message : m));
}

function appendUserChunk(messages: ChatMessage[], update: Json, ctx: AcpReducerContext): ChatMessage[] {
  const id = str(update.messageId);
  const chunk = userChunkText(update.content);
  if (!id || !chunk) return messages;
  const found = ensureUserMessage(messages, id, ctx);
  const message = found.messages[found.index];
  if (message.acpOptimistic) return found.messages;
  return found.messages.map((m, i) => (i === found.index ? { ...m, content: m.content + chunk } : m));
}

function upsertAgentMessage(messages: ChatMessage[], update: Json, ctx: AcpReducerContext): ChatMessage[] {
  const id = str(update.messageId);
  if (!id) return messages;
  const found = ensureAgentMessage(messages, id, ctx);
  let reply = found.messages[found.index];
  if (has(update, 'content')) {
    const text = wholeText(update.content);
    if (text !== undefined) reply = replaceText(reply, text);
  }
  if (has(update, '_meta')) reply = setMessageMeta(reply, patchMeta(reply.acpMeta, update._meta));
  if (reply === found.messages[found.index]) return found.messages;
  return found.messages.map((m, i) => (i === found.index ? reply : m));
}

function appendAgentChunk(messages: ChatMessage[], update: Json, ctx: AcpReducerContext): ChatMessage[] {
  const id = str(update.messageId);
  const chunk = textOf(update.content);
  if (!id) return messages;
  if (!chunk) {
    const note = noteOf(update);
    return note ? withNote(messages, note, ctx) : messages;
  }
  const found = ensureAgentMessage(messages, id, ctx);
  const reply = found.messages[found.index];
  return found.messages.map((m, i) => (i === found.index ? appendText(reply, chunk) : m));
}

function upsertThought(messages: ChatMessage[], update: Json, ctx: AcpReducerContext): ChatMessage[] {
  const id = str(update.messageId);
  if (!id) return messages;
  const found = ensureThoughtMessage(messages, id, ctx);
  let reply = found.messages[found.index];
  if (has(update, 'content')) {
    const text = wholeText(update.content);
    if (text !== undefined) reply = { ...reply, thinking: text || undefined };
  }
  if (has(update, '_meta')) reply = setThoughtMeta(reply, patchMeta(reply.acpThoughtMeta, update._meta));
  if (reply === found.messages[found.index]) return found.messages;
  return found.messages.map((m, i) => (i === found.index ? reply : m));
}

function appendThoughtChunk(messages: ChatMessage[], update: Json, ctx: AcpReducerContext): ChatMessage[] {
  const id = str(update.messageId);
  const chunk = textOf(update.content);
  if (!id || !chunk) return messages;
  const found = ensureThoughtMessage(messages, id, ctx);
  const reply = found.messages[found.index];
  return found.messages.map((m, i) =>
    i === found.index ? { ...reply, thinking: (reply.thinking ?? '') + chunk } : m,
  );
}

function statusOfV2(value: unknown): ToolExecution['status'] {
  if (value === 'completed') return 'completed';
  if (value === 'failed' || value === 'cancelled') return 'failed';
  if (value === 'paused') return 'paused';
  return 'running';
}

function terminalSizeOf(value: unknown): TerminalState['size'] | null | undefined {
  if (value === null) return null;
  if (!isObject(value)) return undefined;
  const cols = value.cols;
  const rows = value.rows;
  if (
    typeof cols !== 'number' ||
    typeof rows !== 'number' ||
    !Number.isInteger(cols) ||
    !Number.isInteger(rows) ||
    cols < 1 ||
    rows < 1
  ) {
    return undefined;
  }
  return { cols, rows };
}

function terminalExitOf(value: unknown): TerminalState['exitStatus'] | null | undefined {
  if (value === null) return null;
  if (!isObject(value)) return undefined;
  const exitCode = value.exitCode;
  const signal = value.signal;
  if (exitCode !== undefined && exitCode !== null && (typeof exitCode !== 'number' || !Number.isInteger(exitCode))) {
    return undefined;
  }
  if (signal !== undefined && signal !== null && typeof signal !== 'string') return undefined;
  return {
    ...(typeof exitCode === 'number' ? { exitCode } : {}),
    ...(typeof signal === 'string' && signal ? { signal: signal.slice(0, 80) } : {}),
  };
}

/** A capabilities patch: any non-object replaces the capability with none, matching the backend. */
function terminalCancelOf(value: unknown): boolean {
  if (!isObject(value)) return false;
  return isObject(value.cancel);
}

function withoutTerminalField<T extends TerminalState>(terminal: T, key: keyof TerminalState): T {
  if (!(key in terminal)) return terminal;
  const copy = { ...terminal };
  delete copy[key];
  return copy;
}

function updateTerminalMessage(
  messages: ChatMessage[],
  id: string,
  terminal: TerminalState,
  ctx: AcpReducerContext,
): ChatMessage[] {
  const index = messages.findIndex((message) => message.terminal?.terminalId === id);
  if (index < 0) {
    return [
      ...messages,
      { id: ctx.createId('msg'), role: 'agent', content: '', ...messageTime(ctx), isComplete: true, terminal },
    ];
  }
  return messages.map((message, i) => (i === index ? { ...message, terminal } : message));
}

function patchTerminal(messages: ChatMessage[], update: Json, ctx: AcpReducerContext): ChatMessage[] {
  const id = str(update.terminalId);
  if (!id || id.length > 200) return messages;
  const existing = messages.find((message) => message.terminal?.terminalId === id)?.terminal;
  let terminal: TerminalState = existing ? { ...existing } : { terminalId: id };
  if (has(update, 'command')) {
    if (update.command === null) terminal = withoutTerminalField(terminal, 'command');
    else {
      const command = str(update.command);
      if (command === undefined) return messages;
      terminal.command = command.slice(0, 2000);
    }
  }
  if (has(update, 'cwd')) {
    if (update.cwd === null) terminal = withoutTerminalField(terminal, 'cwd');
    else {
      const cwd = str(update.cwd);
      if (cwd === undefined) return messages;
      terminal.cwd = cwd.slice(0, 2000);
    }
  }
  if (has(update, 'size')) {
    const size = terminalSizeOf(update.size);
    if (size === undefined) return messages;
    if (size === null) terminal = withoutTerminalField(terminal, 'size');
    else terminal.size = size;
  }
  if (has(update, 'output')) {
    if (update.output === null) {
      terminal = withoutTerminalField(terminal, 'output');
      terminal = withoutTerminalField(terminal, 'truncated');
    } else {
      if (!isObject(update.output)) return messages;
      const data = str(update.output.data);
      if (data === undefined) return messages;
      const snapshot = terminalSnapshot(data);
      if (!snapshot) return messages;
      terminal.output = snapshot.output;
      if (snapshot.truncated) terminal.truncated = true;
      else terminal = withoutTerminalField(terminal, 'truncated');
    }
  }
  if (has(update, 'capabilities')) {
    if (terminalCancelOf(update.capabilities)) terminal.canCancel = true;
    else terminal = withoutTerminalField(terminal, 'canCancel');
  }
  if (has(update, 'exitStatus')) {
    const exitStatus = terminalExitOf(update.exitStatus);
    if (exitStatus === undefined) return messages;
    if (exitStatus === null) terminal = withoutTerminalField(terminal, 'exitStatus');
    else {
      terminal.exitStatus = exitStatus;
      terminal = withoutTerminalField(terminal, 'canCancel');
    }
  }
  if (terminal.exitStatus) terminal = withoutTerminalField(terminal, 'canCancel');
  return updateTerminalMessage(messages, id, terminal, ctx);
}

function appendTerminalChunk(messages: ChatMessage[], update: Json, ctx: AcpReducerContext): ChatMessage[] {
  const id = str(update.terminalId);
  const data = str(update.data);
  if (!id || id.length > 200 || data === undefined) return messages;
  const existing = messages.find((message) => message.terminal?.terminalId === id)?.terminal;
  const appended = appendTerminalData(existing?.output, data);
  if (!appended) return messages;
  const terminal: TerminalState = {
    ...(existing ?? { terminalId: id }),
    output: appended.output,
    ...(existing?.truncated || appended.truncated ? { truncated: true as const } : {}),
  };
  if (!appended.truncated && existing?.truncated) terminal.truncated = true;
  return updateTerminalMessage(messages, id, terminal, ctx);
}

function patchTool(tool: ToolExecution, update: Json): ToolExecution {
  const next: ToolExecution = { ...tool };
  if (has(update, 'title')) next.name = str(update.title) ?? 'Tool';
  if (has(update, 'kind')) next.kind = str(update.kind);
  if (has(update, 'status')) next.status = statusOfV2(update.status);
  if (has(update, 'content')) {
    if (update.content === null) next.details = undefined;
    else if (Array.isArray(update.content)) {
      const details = toDetails(update.content);
      next.details = details?.length ? details : undefined;
    }
  }
  if (has(update, 'locations')) {
    if (update.locations === null) next.locations = undefined;
    else if (Array.isArray(update.locations)) {
      const locations = toLocations(update.locations);
      next.locations = locations?.length ? locations : undefined;
    }
  }
  if (has(update, 'rawInput')) {
    next.command = update.rawInput === null ? undefined : commandOf(update.rawInput);
  }
  if (has(update, 'capabilities')) {
    if (
      isObject(update.capabilities) &&
      isObject(update.capabilities.cancel) &&
      !Array.isArray(update.capabilities.cancel)
    ) {
      next.canCancel = true;
    } else delete next.canCancel;
  }
  if (
    has(update, 'status') &&
    (update.status === 'completed' || update.status === 'failed' || update.status === 'cancelled')
  ) {
    delete next.canCancel;
  }
  if (has(update, '_meta')) {
    const meta = patchMeta(tool.acpMeta, update._meta);
    if (meta === undefined) delete next.acpMeta;
    else next.acpMeta = meta;
  }
  if (has(update, 'name')) {
    const name = str(update.name);
    next.providerToolName = update.name === null ? undefined : name;
  } else if (has(update, '_meta')) {
    const metaPatch = update._meta;
    if (metaPatch === null || (isObject(metaPatch) && ('claudeCode' in metaPatch || 'toolName' in metaPatch))) {
      next.providerToolName = providerToolNameOf(next.acpMeta);
    }
  }
  return next;
}

function createTool(update: Json, ctx: AcpReducerContext): ToolExecution {
  const tool: ToolExecution = {
    id: str(update.toolCallId) ?? '',
    name: 'Tool',
    status: 'running',
    startedAt: ctx.now,
  };
  return patchTool(tool, update);
}

function upsertTool(messages: ChatMessage[], update: Json, ctx: AcpReducerContext): ChatMessage[] {
  const id = str(update.toolCallId);
  if (!id) return messages;
  const messageIndex = messages.findIndex((message) => message.tools?.some((tool) => tool.id === id));
  if (messageIndex < 0) {
    const tool = createTool(update, ctx);
    return withOpenReply(messages, ctx, (reply) => appendTool(reply, tool));
  }
  return messages.map((message, index) => {
    if (index !== messageIndex) return message;
    return {
      ...message,
      tools: (message.tools ?? []).map((tool) => (tool.id === id ? patchTool(tool, update) : tool)),
    };
  });
}

function appendToolContent(messages: ChatMessage[], update: Json, ctx: AcpReducerContext): ChatMessage[] {
  const id = str(update.toolCallId);
  if (!id || !has(update, 'content')) return messages;
  const details = toDetails([update.content]);
  const messageIndex = messages.findIndex((message) => message.tools?.some((tool) => tool.id === id));
  if (messageIndex < 0) {
    const tool: ToolExecution = {
      id,
      name: 'Tool',
      status: 'running',
      startedAt: ctx.now,
      ...(details?.length ? { details } : {}),
    };
    return withOpenReply(messages, ctx, (reply) => appendTool(reply, tool));
  }
  if (!details?.length) return messages;
  return messages.map((message, index) => {
    if (index !== messageIndex) return message;
    return {
      ...message,
      tools: (message.tools ?? []).map((tool) =>
        tool.id === id ? { ...tool, details: [...(tool.details ?? []), ...details] } : tool,
      ),
    };
  });
}

const SESSION_MESSAGE_FIELDS = [
  'senderSessionId',
  'recipientSessionId',
  'senderMessageId',
  'recipientMessageId',
] as const;

const MAX_SESSION_MESSAGE_CHARS = 50_000;
const MAX_SESSION_MESSAGE_ID_CHARS = 200;

function sessionMessageMetaOf(
  existing: ChatMessage['sessionMessage'] | undefined,
  messageId: string,
  update: Json,
): ChatMessage['sessionMessage'] | null {
  const meta: NonNullable<ChatMessage['sessionMessage']> = { ...(existing ?? { messageId }) };
  meta.messageId = messageId;
  for (const field of SESSION_MESSAGE_FIELDS) {
    if (!has(update, field)) continue;
    if (update[field] === null) {
      delete meta[field];
    } else {
      const value = str(update[field]);
      if (!value || value.length > MAX_SESSION_MESSAGE_ID_CHARS) return null;
      meta[field] = value;
    }
  }
  return meta;
}

function upsertSessionMessage(messages: ChatMessage[], update: Json, ctx: AcpReducerContext): ChatMessage[] {
  const id = str(update.messageId);
  if (!id || id.length > MAX_SESSION_MESSAGE_ID_CHARS) return messages;
  const index = messages.findIndex((message) => message.sessionMessage?.messageId === id);
  const existing = index >= 0 ? messages[index] : undefined;
  const meta = sessionMessageMetaOf(existing?.sessionMessage, id, update);
  if (!meta) return messages;
  let content = existing?.content ?? '';
  if (has(update, 'content')) {
    const text = wholeText(update.content);
    if (text === undefined) return messages;
    content = text.slice(0, MAX_SESSION_MESSAGE_CHARS);
  }
  if (existing) {
    return messages.map((message, i) =>
      i === index ? { ...message, content, sessionMessage: meta } : message,
    );
  }
  return [
    ...messages,
    {
      id: ctx.createId('msg'),
      role: 'agent',
      content,
      ...messageTime(ctx),
      isComplete: true,
      sessionMessage: meta,
    },
  ];
}

function appendSessionMessageChunk(messages: ChatMessage[], update: Json, ctx: AcpReducerContext): ChatMessage[] {
  const id = str(update.messageId);
  const chunk = userChunkText(update.content) ?? textOf(update.content);
  if (!id || id.length > MAX_SESSION_MESSAGE_ID_CHARS || !chunk) return messages;
  const index = messages.findIndex((message) => message.sessionMessage?.messageId === id);
  if (index >= 0) {
    return messages.map((message, i) =>
      i === index
        ? { ...message, content: (message.content + chunk).slice(0, MAX_SESSION_MESSAGE_CHARS) }
        : message,
    );
  }
  return [
    ...messages,
    {
      id: ctx.createId('msg'),
      role: 'agent',
      content: chunk.slice(0, MAX_SESSION_MESSAGE_CHARS),
      ...messageTime(ctx),
      isComplete: true,
      sessionMessage: { messageId: id },
    },
  ];
}

function toPlanV2(entries: unknown): PlanEntry[] {
  if (!Array.isArray(entries)) return [];
  return entries.filter(isObject).flatMap((entry) => {
    const content = str(entry.content);
    const status = entry.status;
    if (
      !content ||
      (status !== 'pending' && status !== 'in_progress' && status !== 'completed' && status !== 'cancelled')
    ) {
      return [];
    }
    return [{ content, status, priority: str(entry.priority) }];
  });
}

function updatePlan(messages: ChatMessage[], update: Json, ctx: AcpReducerContext): ChatMessage[] {
  const plan = isObject(update.plan) ? update.plan : undefined;
  const planId = plan ? str(plan.planId) : undefined;
  if (!plan || !planId) return messages;
  const entries = plan.type === 'items' ? toPlanV2(plan.entries) : undefined;
  const replaces = (message: ChatMessage): ChatMessage => {
    const next = { ...message, planId };
    if (entries === undefined) {
      delete next.plan;
      return next;
    }
    return { ...next, plan: entries };
  };
  const index = messages.findIndex((message) => message.role === 'agent' && message.planId === planId);
  if (index >= 0) return messages.map((m, i) => (i === index ? replaces(m) : m));
  if (entries === undefined || entries.length === 0) return messages;
  const open = openReplyIndex(messages);
  if (open >= 0 && messages[open].planId === undefined) {
    return messages.map((m, i) => (i === open ? replaces(m) : m));
  }
  const fresh: ChatMessage = {
    id: ctx.createId('msg'),
    role: 'agent',
    content: '',
    ...messageTime(ctx),
    plan: entries,
    planId,
  };
  return [...messages, fresh];
}

function removePlan(messages: ChatMessage[], update: Json): ChatMessage[] {
  const planId = str(update.planId);
  if (!planId) return messages;
  const index = messages.findIndex((message) => message.role === 'agent' && message.planId === planId);
  if (index < 0) return messages;
  return messages.map((message, i) => {
    if (i !== index) return message;
    const { plan: _plan, planId: _id, ...rest } = message;
    return rest as ChatMessage;
  });
}

/** Applies one ACP v2 `session/update` payload. */
export function applyAcpV2Update(
  messages: ChatMessage[],
  update: unknown,
  ctx: AcpReducerContext,
): ChatMessage[] {
  if (!isObject(update)) return messages;
  switch (update.sessionUpdate) {
    case 'user_message':
      return upsertUserMessage(messages, update, ctx);
    case 'user_message_chunk':
      return appendUserChunk(messages, update, ctx);
    case 'agent_message':
      return upsertAgentMessage(messages, update, ctx);
    case 'agent_message_chunk':
      return appendAgentChunk(messages, update, ctx);
    case 'agent_thought':
      return upsertThought(messages, update, ctx);
    case 'agent_thought_chunk':
      return appendThoughtChunk(messages, update, ctx);
    case 'session_message':
      return upsertSessionMessage(messages, update, ctx);
    case 'session_message_chunk':
      return appendSessionMessageChunk(messages, update, ctx);
    case 'tool_call_update':
      return upsertTool(messages, update, ctx);
    case 'tool_call_content_chunk':
      return appendToolContent(messages, update, ctx);
    case 'terminal_update':
      return patchTerminal(messages, update, ctx);
    case 'terminal_output_chunk':
      return appendTerminalChunk(messages, update, ctx);
    case 'plan_update':
      return updatePlan(messages, update, ctx);
    case 'plan_removed':
      return removePlan(messages, update);
    case 'compaction_update':
    case 'compaction_summary_chunk':
    case 'notice':
      return applyAcpUpdate(messages, update, ctx);
    default:
      return messages;
  }
}

/** Drops the live cancel capability of a work item after the agent accepted its cancel. */
export function clearWorkCancel(messages: ChatMessage[], kind: string, itemId: string): ChatMessage[] {
  if (kind === 'terminal') {
    let changed = false;
    const next = messages.map((message) => {
      if (message.terminal?.terminalId !== itemId || !message.terminal.canCancel) return message;
      changed = true;
      const { canCancel: _cancel, ...terminal } = message.terminal;
      return { ...message, terminal };
    });
    return changed ? next : messages;
  }
  if (kind === 'tool_call') {
    let changed = false;
    const next = messages.map((message) => {
      if (!message.tools?.some((tool) => tool.id === itemId && tool.canCancel)) return message;
      changed = true;
      return {
        ...message,
        tools: message.tools.map((tool) => {
          if (tool.id !== itemId || !tool.canCancel) return tool;
          const { canCancel: _cancel, ...rest } = tool;
          return rest;
        }),
      };
    });
    return changed ? next : messages;
  }
  return messages;
}

/** Applies one ACP v2 update replayed from history: its messages carry no known time. */
export function applyReplayV2Update(
  messages: ChatMessage[],
  update: unknown,
  ctx: AcpReducerContext,
): ChatMessage[] {
  return applyAcpV2Update(messages, update, { ...ctx, hasKnownTime: false });
}

/** Binds the optimistic user prompt to the `messageId` from the prompt response. */
export function acceptPromptMessage(messages: ChatMessage[], messageId: string): ChatMessage[] {
  const existing = messages.findIndex((m) => m.role === 'user' && m.acpMessageId === messageId);
  if (existing >= 0) {
    if (!messages[existing].acpPending) return messages;
    return messages.map((m, i) => (i === existing ? bindPending(m, messageId) : m));
  }
  const pending = lastPendingUserIndex(messages);
  if (pending < 0) return messages;
  return messages.map((m, i) => (i === pending ? bindPending(m, messageId) : m));
}
