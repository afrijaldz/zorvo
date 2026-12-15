import type { AgentActivity, AgentTask, AgentTaskStatus, AgentTasks } from './agent-tasks';

/** The foreground or mirrored state a v2 agent reports for a session. */
export interface V2WorkState {
  state: string;
  stopReason?: string;
}

/** A session-directed message seen on a child's transcript (kept bounded, not rendered in the parent chat). */
export interface V2ChildMessage {
  messageId: string;
  senderSessionId?: string;
  recipientSessionId?: string;
  text: string;
}

export interface V2ChildSession {
  sessionId: string;
  parentSessionId?: string;
  title?: string;
  description?: string;
  cwd?: string;
  cancel: boolean;
  state?: V2WorkState;
  background: V2BackgroundState;
  startedAt: number;
  updatedAt: number;
  lastText?: string;
  lastMessage?: V2ChildMessage;
  activities: V2ChildActivity[];
}

export interface V2ChildActivity {
  name: string;
  description?: string;
  at?: number;
}

export type V2BackgroundItem =
  | { type: 'terminal'; terminalId: string }
  | { type: 'tool_call'; toolCallId: string }
  | { type: 'subagent'; sessionId: string }
  | { type: 'unknown'; rawType?: string };

export interface V2BackgroundState {
  /** False when the agent has not reported a list (omitted or null), which is not "nothing running". */
  reported: boolean;
  items: V2BackgroundItem[];
}

export interface V2SessionRuntime {
  children: Record<string, V2ChildSession>;
  background: V2BackgroundState;
  state?: V2WorkState;
}

export function emptyV2Runtime(): V2SessionRuntime {
  return { children: {}, background: { reported: false, items: [] } };
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const has = (object: Json, key: string) => Object.prototype.hasOwnProperty.call(object, key);

const MAX_TEXT = 2000;
const MAX_ACTIVITIES = 5;

function bounded(text: string, max = MAX_TEXT): string {
  return text.length > max ? text.slice(0, max) : text;
}

function workStateOf(value: unknown): V2WorkState | null | undefined {
  if (value === null) return null;
  if (!isObject(value)) return undefined;
  const state = str(value.state);
  if (!state) return undefined;
  const stopReason = str(value.stopReason);
  return { state, ...(stopReason ? { stopReason } : {}) };
}

function applySubagentUpdate(
  runtime: V2SessionRuntime,
  update: Json,
  now: number,
  outerChildSessionId: string | undefined,
): V2SessionRuntime {
  const sessionId = str(update.sessionId);
  if (!sessionId || sessionId.length > 200) return runtime;
  const existing = runtime.children[sessionId];
  const child: V2ChildSession = existing
    ? { ...existing, activities: existing.activities, updatedAt: now }
    : {
        sessionId,
        ...(outerChildSessionId ? { parentSessionId: outerChildSessionId } : {}),
        cancel: false,
        background: { reported: false, items: [] },
        startedAt: now,
        updatedAt: now,
        activities: [],
      };
  if (has(update, 'title')) {
    if (update.title === null) delete child.title;
    else {
      const title = str(update.title);
      if (title === undefined) return runtime;
      child.title = bounded(title, 200);
    }
  }
  if (has(update, 'description')) {
    if (update.description === null) delete child.description;
    else {
      const description = str(update.description);
      if (description === undefined) return runtime;
      child.description = bounded(description, 1000);
    }
  }
  if (has(update, 'cwd')) {
    if (update.cwd === null) delete child.cwd;
    else {
      const cwd = str(update.cwd);
      if (cwd === undefined) return runtime;
      child.cwd = bounded(cwd, 1000);
    }
  }
  if (has(update, 'capabilities')) {
    child.cancel =
      isObject(update.capabilities) &&
      isObject(update.capabilities.cancel) &&
      !Array.isArray(update.capabilities.cancel);
  }
  if (has(update, 'state')) {
    const state = workStateOf(update.state);
    if (state === undefined) return runtime;
    if (state === null) delete child.state;
    else child.state = state;
  }
  return { ...runtime, children: { ...runtime.children, [sessionId]: child } };
}

function childText(content: unknown, whole: boolean): string | undefined {
  if (content === null) return '';
  if (isObject(content)) {
    const text = str(content.text);
    return text === undefined ? undefined : text;
  }
  if (!Array.isArray(content)) return undefined;
  if (!whole) {
    const block = content[0];
    return isObject(block) && block.type === 'text' ? (str(block.text) ?? '') : undefined;
  }
  return content
    .flatMap((block) => (isObject(block) && block.type === 'text' ? [str(block.text) ?? ''] : []))
    .join('');
}

function applyChildMessage(child: V2ChildSession, update: Json, now: number): V2ChildSession | undefined {
  const messageId = str(update.messageId);
  if (!messageId || messageId.length > 200) return undefined;
  const isChunk = update.sessionUpdate === 'session_message_chunk';
  let message: V2ChildMessage =
    child.lastMessage?.messageId === messageId ? { ...child.lastMessage } : { messageId, text: '' };
  if (has(update, 'senderSessionId')) {
    if (update.senderSessionId === null) delete message.senderSessionId;
    else {
      const sender = str(update.senderSessionId);
      if (sender === undefined) return undefined;
      message.senderSessionId = sender;
    }
  }
  if (has(update, 'recipientSessionId')) {
    if (update.recipientSessionId === null) delete message.recipientSessionId;
    else {
      const recipient = str(update.recipientSessionId);
      if (recipient === undefined) return undefined;
      message.recipientSessionId = recipient;
    }
  }
  if (isChunk) {
    const chunk = childText(update.content, false);
    if (!chunk) return undefined;
    message = { ...message, text: bounded(message.text + chunk) };
  } else if (has(update, 'content')) {
    const text = childText(update.content, true);
    if (text === undefined) return undefined;
    message = { ...message, text: bounded(text) };
  }
  return { ...child, lastMessage: message, updatedAt: now };
}

function applyChildUpdate(
  runtime: V2SessionRuntime,
  childSessionId: string,
  update: Json,
  now: number,
): V2SessionRuntime {
  if (update.sessionUpdate === 'subagent_update') {
    return applySubagentUpdate(runtime, update, now, childSessionId);
  }
  const existing = runtime.children[childSessionId];
  if (!existing) return runtime;
  let child: V2ChildSession = { ...existing };
  switch (update.sessionUpdate) {
    case 'state_update': {
      const state = str(update.state);
      if (!state && !has(update, 'background')) return runtime;
      if (state) {
        const stopReason = str(update.stopReason);
        child.state = { state, ...(stopReason ? { stopReason } : {}) };
      }
      child.background = backgroundStateOf(update.background);
      break;
    }
    case 'agent_message':
    case 'agent_message_chunk': {
      const chunk = childText(update.content, update.sessionUpdate === 'agent_message');
      if (chunk === undefined || (!chunk && update.sessionUpdate === 'agent_message_chunk')) return runtime;
      child.lastText =
        update.sessionUpdate === 'agent_message_chunk'
          ? bounded((existing.lastText ?? '') + chunk)
          : bounded(chunk);
      break;
    }
    case 'session_message':
    case 'session_message_chunk': {
      const next = applyChildMessage(child, update, now);
      if (!next) return runtime;
      child = next;
      break;
    }
    case 'tool_call_update': {
      const title = str(update.title);
      if (!title) return runtime;
      const name = bounded(title, 120);
      const description = str(update.kind);
      const last = existing.activities[existing.activities.length - 1];
      if (last && last.name === name && last.description === description) {
        child.activities = [...existing.activities.slice(0, -1), { ...last, at: now }];
      } else {
        child.activities = [...existing.activities, { name, ...(description ? { description } : {}), at: now }].slice(
          -MAX_ACTIVITIES,
        );
      }
      break;
    }
    default:
      return runtime;
  }
  child.updatedAt = now;
  return { ...runtime, children: { ...runtime.children, [childSessionId]: child } };
}

function backgroundStateOf(value: unknown): V2BackgroundState {
  if (!Array.isArray(value)) return { reported: false, items: [] };
  const items = value.flatMap((item) => {
    const parsed = parseBackgroundItem(item);
    return parsed ? [parsed] : [];
  });
  return { reported: true, items };
}

function parseBackgroundItem(raw: unknown): V2BackgroundItem | undefined {
  if (!isObject(raw)) return undefined;
  const type = raw.type;
  if (type === 'terminal') {
    const terminalId = str(raw.terminalId);
    return terminalId ? { type: 'terminal', terminalId } : { type: 'unknown', rawType: type };
  }
  if (type === 'tool_call') {
    const toolCallId = str(raw.toolCallId);
    return toolCallId ? { type: 'tool_call', toolCallId } : { type: 'unknown', rawType: type };
  }
  if (type === 'subagent') {
    const sessionId = str(raw.sessionId);
    return sessionId ? { type: 'subagent', sessionId } : { type: 'unknown', rawType: type };
  }
  return { type: 'unknown', ...(typeof type === 'string' ? { rawType: type } : {}) };
}

/** Folds one ACP v2 session update into the side state kept outside the transcript. */
export function applyV2RuntimeUpdate(
  runtime: V2SessionRuntime,
  update: unknown,
  options: { now: number; childSessionId?: string },
): V2SessionRuntime {
  if (!isObject(update)) return runtime;
  if (options.childSessionId) {
    return applyChildUpdate(runtime, options.childSessionId, update, options.now);
  }
  switch (update.sessionUpdate) {
    case 'subagent_update':
      return applySubagentUpdate(runtime, update, options.now, undefined);
    case 'state_update': {
      const next: V2SessionRuntime = { ...runtime };
      const state = str(update.state);
      if (state) {
        const stopReason = str(update.stopReason);
        next.state = { state, ...(stopReason ? { stopReason } : {}) };
      }
      next.background = backgroundStateOf(update.background);
      return next;
    }
    default:
      return runtime;
  }
}

/** Whether a reported background list currently has work (an unknown item still counts). */
export function hasV2BackgroundWork(runtime: V2SessionRuntime | undefined): boolean {
  return Boolean(runtime?.background.reported && runtime.background.items.length > 0);
}

function isWorkingState(state: V2WorkState | undefined): boolean {
  return state?.state === 'running' || state?.state === 'requires_action';
}

function childHasBackgroundWork(child: V2ChildSession): boolean {
  return child.background.reported && child.background.items.length > 0;
}

function taskStatusOf(state: V2WorkState | undefined): AgentTaskStatus {
  if (!state) return 'unknown';
  switch (state.state) {
    case 'running':
    case 'requires_action':
      return 'working';
    case 'idle':
      if (state.stopReason === 'error') return 'failed';
      if (state.stopReason === 'cancelled') return 'stopped';
      return 'done';
    default:
      return 'unknown';
  }
}

/** Child sessions as background agent tasks: working children and those listed in `background`. */
export function v2ChildTasks(runtime: V2SessionRuntime | undefined): AgentTasks | null {
  if (!runtime) return null;
  const listed = new Set(
    runtime.background.reported
      ? runtime.background.items.flatMap((item) => (item.type === 'subagent' ? [item.sessionId] : []))
      : [],
  );
  const tasks: AgentTask[] = Object.values(runtime.children)
    .filter(
      (child) =>
        isWorkingState(child.state) ||
        childHasBackgroundWork(child) ||
        listed.has(child.sessionId),
    )
    .map((child): AgentTask => {
      const foreground = isWorkingState(child.state);
      const status = foreground || childHasBackgroundWork(child) ? 'working' : taskStatusOf(child.state);
      const ended = status === 'working' || status === 'unknown' ? undefined : child.updatedAt;
      const activities: AgentActivity[] = child.activities.map((activity) => ({
        name: activity.name,
        description: activity.description ?? '',
        ...(activity.at === undefined ? {} : { at: activity.at }),
      }));
      const label = child.title ?? child.description ?? 'Subagent';
      return {
        id: child.sessionId,
        label: bounded(label, 120),
        description: bounded(child.description ?? '', 300),
        status,
        startedAt: child.startedAt,
        ...(ended === undefined ? {} : { endedAt: ended }),
        lastActivityAt: child.updatedAt,
        isBackground: true,
        activities,
        ...(foreground && child.cancel
          ? { cancel: { kind: 'subagent' as const, id: child.sessionId } }
          : {}),
      };
    });
  if (tasks.length === 0) return null;
  return { asOf: Math.max(...tasks.map((task) => task.lastActivityAt ?? 0)), tasks, more: 0 };
}
