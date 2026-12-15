import { useCallback, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useBackgroundProcesses } from './useBackgroundProcesses';
import { useLatest } from './useLatest';
import { backgroundTasksOf, type BackgroundTask } from '../lib/background-tasks';
import type { V2SessionRuntime } from '../lib/acp-v2-state';
import type { ChatMessage, Session } from '../types';

export interface BackgroundTasksArgs {
  sessions: readonly Session[];
  transcripts: Readonly<Record<string, readonly ChatMessage[]>>;
  isBusy: (sessionId: string) => boolean;
  busySince: (sessionId: string) => number | undefined;
  needsApproval: (sessionId: string) => boolean;
  /** The session on screen: while it has a shell command alive, its listening ports are read too. */
  portsFor?: string | null;
  /**
   * Stops an agent's turn through the app's interrupt path, which also answers
   * pending permission requests and handles a starting or rewinding agent.
   */
  stopAgent: (sessionId: string) => void | Promise<void>;
  /** Cancels ACP v2 work that advertises its cancel capability. */
  cancelWork?: (sessionId: string, kind: string, itemId: string, childSessionId?: string) => Promise<void>;
  /** ACP v2 per-session side state. */
  v2Runtime?: Readonly<Record<string, V2SessionRuntime>>;
  onError: (message: string) => void;
}

function stopCall(
  task: BackgroundTask,
  stopAgent: BackgroundTasksArgs['stopAgent'],
  cancelWork: BackgroundTasksArgs['cancelWork'],
): Promise<unknown> {
  if (task.cancel) {
    return cancelWork
      ? cancelWork(task.sessionId, task.cancel.kind, task.cancel.id, task.cancel.childSessionId)
      : Promise.resolve();
  }
  switch (task.kind) {
    case 'agent':
      return Promise.resolve(stopAgent(task.sessionId));
    case 'shell':
      return task.pid === undefined ? Promise.resolve() : invoke('stop_background_process', { pid: task.pid });
    case 'subagent':
      return Promise.resolve();
  }
}

/** What is running in the background, for the overview card and the task tabs, with Stop. */
export interface BackgroundTasks {
  tasks: BackgroundTask[];
  /** True when the backend call succeeded; false after reporting the failure through `onError`. */
  stop: (task: BackgroundTask) => Promise<boolean>;
}

export function useBackgroundTasks(args: BackgroundTasksArgs): BackgroundTasks {
  const { sessions, transcripts, isBusy, busySince, needsApproval, portsFor, stopAgent, cancelWork, v2Runtime, onError } = args;
  const [withPorts, setWithPorts] = useState(false);
  const hasLiveSessions = sessions.some((s) => s.status === 'running');
  const { processes, readAt, reload } = useBackgroundProcesses(hasLiveSessions, withPorts, onError);

  const isBusyRef = useLatest(isBusy);
  const busySinceRef = useLatest(busySince);
  const needsApprovalRef = useLatest(needsApproval);
  const busyKey = sessions
    .filter((session) => isBusy(session.id))
    .map((session) => `${session.id}:${busySince(session.id) ?? ''}:${needsApproval(session.id) ? 1 : 0}`)
    .join(',');

  const tasks = useMemo(
    () =>
      backgroundTasksOf({
        sessions,
        transcripts,
        isBusy: (id) => isBusyRef.current(id),
        busySince: (id) => busySinceRef.current(id),
        needsApproval: (id) => needsApprovalRef.current(id),
        processes,
        processesReadAt: readAt,
        v2: v2Runtime,
      }),
    // `busyKey` captures every change in busy/since/approval state across `sessions`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessions, transcripts, processes, readAt, busyKey, v2Runtime],
  );

  // The card and the task tab show a shell command's ports; finding them is slow, so only while one is on screen.
  const hasShellOnScreen = Boolean(portsFor) && tasks.some((task) => task.kind === 'shell' && task.sessionId === portsFor);
  if (hasShellOnScreen !== withPorts) setWithPorts(hasShellOnScreen);

  const stop = useCallback(
    async (task: BackgroundTask): Promise<boolean> => {
      let isStopped = true;
      try {
        await stopCall(task, stopAgent, cancelWork);
      } catch (error) {
        isStopped = false;
        onError(`Could not stop ${task.name}: ${String(error)}`);
      }
      reload();
      return isStopped;
    },
    [cancelWork, onError, reload, stopAgent],
  );

  return { tasks, stop };
}
