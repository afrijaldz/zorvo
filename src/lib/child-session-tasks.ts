import type { AgentActivity, AgentTask, AgentTaskStatus, AgentTasks } from './agent-tasks';

/** Live child subagents pushed by an agent over `opencode/session/child_update`. */
export interface ChildSessionTaskState {
  tasks: AgentTask[];
  asOf: number;
}

const MAX_ACTIVITIES = 5;
const MAX_CHILD_TASKS = 30;
const MAX_ID_CHARS = 200;
const MAX_LABEL_CHARS = 120;
const MAX_ACTIVITY_NAME_CHARS = 80;

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function boundedText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return Array.from(trimmed).slice(0, max).join('');
}

function mapChildStatus(raw: unknown): AgentTaskStatus | undefined {
  switch (raw) {
    case 'created':
    case 'running':
      return 'working';
    case 'completed':
      return 'done';
    case 'failed':
      return 'failed';
    case 'interrupted':
      return 'stopped';
    default:
      return undefined;
  }
}

function isTerminalStatus(status: AgentTaskStatus): boolean {
  return status === 'done' || status === 'failed' || status === 'stopped';
}

function stripTitlePrefix(toolTitle: string, childTitle: string | undefined): string {
  if (!childTitle) return toolTitle;
  const prefix = `${childTitle}: `;
  return toolTitle.startsWith(prefix) ? toolTitle.slice(prefix.length).trim() || toolTitle : toolTitle;
}

function activityFromUpdate(update: unknown, childTitle: string | undefined, now: number): AgentActivity | null {
  if (!isObject(update)) return null;
  if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return null;
  const rawTitle = boundedText(update.title, MAX_LABEL_CHARS);
  if (!rawTitle) return null;
  const name = boundedText(stripTitlePrefix(rawTitle, childTitle), MAX_ACTIVITY_NAME_CHARS);
  if (!name) return null;
  return { name, description: '', at: now };
}

function appendActivity(activities: readonly AgentActivity[], next: AgentActivity): AgentActivity[] {
  const last = activities[activities.length - 1];
  if (last && last.name === next.name && last.description === next.description) {
    return [...activities.slice(0, -1), next];
  }
  return [...activities, next].slice(-MAX_ACTIVITIES);
}

function capTasks(tasks: readonly AgentTask[]): AgentTask[] {
  if (tasks.length <= MAX_CHILD_TASKS) return [...tasks];
  // Keep working tasks first, then the newest finished ones within the cap.
  const working = tasks.filter((task) => !isTerminalStatus(task.status));
  const finished = tasks.filter((task) => isTerminalStatus(task.status));
  const keptFinished = finished.slice(-Math.max(0, MAX_CHILD_TASKS - working.length));
  const keptIds = new Set([...working, ...keptFinished].map((task) => task.id));
  return tasks.filter((task) => keptIds.has(task.id)).slice(-MAX_CHILD_TASKS);
}

/**
 * Folds one `opencode/session/child_update` payload into the session's live child task list.
 * Unknown or malformed payloads return the previous array reference unchanged.
 */
export function applyChildSessionUpdate(
  tasks: readonly AgentTask[],
  raw: unknown,
  now: number,
): AgentTask[] {
  if (!isObject(raw)) return tasks as AgentTask[];
  const id = typeof raw.childSessionId === 'string' ? raw.childSessionId.trim() : '';
  const idLen = Array.from(id).length;
  if (idLen < 1 || idLen > MAX_ID_CHARS) return tasks as AgentTask[];

  const title = boundedText(raw.title, MAX_LABEL_CHARS);
  const existingIndex = tasks.findIndex((task) => task.id === id);
  const existing = existingIndex >= 0 ? tasks[existingIndex] : undefined;

  if (raw.type === 'status') {
    const status = mapChildStatus(raw.status);
    if (!status) return tasks as AgentTask[];
    const next: AgentTask = {
      id,
      label: title ?? existing?.label ?? 'Subagent',
      description: existing?.description ?? '',
      status,
      startedAt: existing?.startedAt ?? now,
      ...(isTerminalStatus(status) ? { endedAt: now } : {}),
      lastActivityAt: now,
      agentType: existing?.agentType ?? 'Subagent',
      isBackground: true,
      activities: existing?.activities ?? [],
    };
    if (existingIndex >= 0) {
      return tasks.map((task, idx) => (idx === existingIndex ? next : task));
    }
    return capTasks([...tasks, next]);
  }

  if (raw.type === 'update') {
    if (existing && isTerminalStatus(existing.status)) return tasks as AgentTask[];
    const label = title ?? existing?.label ?? 'Subagent';
    const activity = activityFromUpdate(raw.update, title ?? existing?.label, now);
    const next: AgentTask = {
      id,
      label,
      description: existing?.description ?? '',
      status: existing?.status ?? 'working',
      startedAt: existing?.startedAt ?? now,
      lastActivityAt: now,
      agentType: existing?.agentType ?? 'Subagent',
      isBackground: true,
      activities: activity ? appendActivity(existing?.activities ?? [], activity) : (existing?.activities ?? []),
    };
    if (existingIndex >= 0) {
      return tasks.map((task, idx) => (idx === existingIndex ? next : task));
    }
    return capTasks([...tasks, next]);
  }

  return tasks as AgentTask[];
}

/** Merges polled background agent tasks (Qwen) and live pushed child sessions (OpenCode) into one view. */
export function mergeAgentTasks(
  polled: AgentTasks | null | undefined,
  live: ChildSessionTaskState | AgentTasks | null | undefined,
): AgentTasks | null {
  const hasPolled = Boolean(polled && (polled.tasks.length > 0 || polled.more > 0));
  const hasLive = Boolean(live && live.tasks.length > 0);
  if (!hasPolled && !hasLive) return null;
  if (!hasLive) return polled ?? null;
  if (!hasPolled) {
    return { asOf: live!.asOf ?? 0, tasks: live!.tasks, more: 0 };
  }
  const byId = new Map<string, AgentTask>();
  for (const task of polled!.tasks) byId.set(task.id, task);
  for (const task of live!.tasks) byId.set(task.id, task);
  const asOf = Math.max(polled!.asOf ?? 0, live!.asOf ?? 0);
  return {
    asOf,
    tasks: [...byId.values()],
    more: polled!.more,
  };
}
