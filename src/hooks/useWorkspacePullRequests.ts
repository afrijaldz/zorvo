import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { FolderPullRequests } from '../lib/pull-request-look';
import { type PullRequestStatus } from './usePullRequest';

/** A focus or visibility return reads a folder again once its last read is this old. */
export const FOCUS_REFRESH_MS = 5_000;
/** A turn end reads a folder again once its last read is this old: an agent may have pushed or opened one. */
export const TURN_REFRESH_MS = 5_000;
/** The folder of the session on screen is read this often while an open PR has running checks. */
export const PENDING_REFRESH_MS = 10_000;
/** The folder of the session on screen is read this often while focused and idle. */
export const LIVE_REFRESH_MS = 10_000;
/** Tolerance for browser timer coalescing so a slightly early interval tick is never skipped. */
const TIMER_JITTER_MS = 1_000;

interface Answer {
  branch: string | null;
  pullRequests: PullRequestStatus[];
}

const NONE: ReadonlyMap<string, FolderPullRequests> = new Map();

/** How many busy sessions each folder holds. */
function countsOf(folders: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const folder of folders) counts.set(folder, (counts.get(folder) ?? 0) + 1);
  return counts;
}

/** True when any open (including draft) PR in `folder` still has running/queued checks. */
function hasPendingChecks(folder: FolderPullRequests | undefined): boolean {
  if (!folder) return false;
  return folder.pullRequests.some((pr) => pr.state === 'open' && pr.checks.pending > 0);
}

/**
 * The pull requests of each session folder, one `gh pr list` per folder, kept in memory: read when a
 * folder first appears, on window focus or visibility return at most every `FOCUS_REFRESH_MS`, when a
 * session there ends its turn (it leaves `busyFolders`, the folder of every session at work) at most
 * once every `TURN_REFRESH_MS`, every `PENDING_REFRESH_MS` for `liveFolder` while any open PR has
 * running checks and the window is visible, and every `LIVE_REFRESH_MS` while focused and idle.
 * Nothing is read while `isEnabled` is false (gh missing or signed out), and the backend runs nothing
 * for a folder without a github.com remote. Reads go one at a time, with `liveFolder` prioritized.
 *
 * A failed read is quiet and keeps what was shown, so a blip in `gh` (a timeout, a rate limit, a
 * signed-out minute) does not blank the row; the next tick, focus or turn end tries again.
 */
export function useWorkspacePullRequests(
  paths: readonly string[],
  isEnabled: boolean,
  busyFolders: readonly string[],
  { liveFolder, liveSessionId, liveRefreshKey }: { liveFolder?: string; liveSessionId?: string; liveRefreshKey?: string } = {},
): ReadonlyMap<string, FolderPullRequests> {
  const [folders, setFolders] = useState<ReadonlyMap<string, FolderPullRequests>>(NONE);
  const readAt = useRef(new Map<string, number>());
  const inFlight = useRef(new Set<string>());
  const queue = useRef<Promise<void>>(Promise.resolve());
  const isMounted = useRef(true);
  const pathsKey = [...new Set(paths)].sort().join('\n');

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  const setFolder = useCallback((path: string, folder: FolderPullRequests | null) => {
    setFolders((current) => {
      if (folder === null && !current.has(path)) return current;
      const next = new Map(current);
      if (folder) next.set(path, folder);
      else next.delete(path);
      return next;
    });
  }, []);

  /** Keeps what a folder showed but marks it as not refreshed, so a stale row never reads as current. */
  const markStale = useCallback((path: string) => {
    setFolders((current) => {
      const folder = current.get(path);
      if (!folder || folder.pullRequests.every((pullRequest) => pullRequest.stale)) return current;
      const next = new Map(current);
      next.set(path, {
        ...folder,
        pullRequests: folder.pullRequests.map((pullRequest) => ({ ...pullRequest, stale: true })),
      });
      return next;
    });
  }, []);

  const read = useCallback(
    (path: string) => {
      if (inFlight.current.has(path)) return;
      inFlight.current.add(path);
      readAt.current.set(path, Date.now());
      queue.current = queue.current.then(async () => {
        try {
          const answer = await invoke<Answer | null>('workspace_pull_requests', { path });
          if (!isMounted.current) return;
          setFolder(path, answer ? { branch: answer.branch, pullRequests: answer.pullRequests } : null);
        } catch {
          // Quiet: what was shown stays, marked as not refreshed, and the next tick or focus reads it again.
          if (!isMounted.current) return;
          markStale(path);
        } finally {
          inFlight.current.delete(path);
        }
      });
    },
    [markStale, setFolder],
  );

  /** Reads each of `folders` whose last read is older than `age`, or that was never read. */
  const readIfOlder = useCallback(
    (folders: Iterable<string>, age: number) => {
      const now = Date.now();
      for (const path of folders) {
        const last = readAt.current.get(path);
        if (last === undefined || now - last >= age) read(path);
      }
    },
    [read],
  );
  const readOlderThan = useCallback(
    (age: number) => {
      const listed = pathsKey ? pathsKey.split('\n') : [];
      const ordered =
        liveFolder && listed.includes(liveFolder)
          ? [liveFolder, ...listed.filter((path) => path !== liveFolder)]
          : listed;
      readIfOlder(ordered, age);
    },
    [liveFolder, pathsKey, readIfOlder],
  );

  // A folder that appears is read at once; one already read waits for its next refresh. After gh was
  // signed out (or missing) every folder is read again, since what was kept may have changed meanwhile.
  const wasEnabled = useRef(isEnabled);
  useEffect(() => {
    if (isEnabled && !wasEnabled.current) readAt.current.clear();
    wasEnabled.current = isEnabled;
    if (isEnabled) readOlderThan(Number.POSITIVE_INFINITY);
  }, [isEnabled, readOlderThan]);

  const liveHasPending = hasPendingChecks(liveFolder ? folders.get(liveFolder) : undefined);

  // Keep the active folder's checks current: faster (and even while unfocused, as long as the window
  // is visible) while an open PR has running checks; quieter focused-only polling once settled.
  useEffect(() => {
    if (!isEnabled || !liveFolder) return;
    const interval = liveHasPending ? PENDING_REFRESH_MS : LIVE_REFRESH_MS;
    const timer = setInterval(() => {
      const shouldPoll = liveHasPending ? document.visibilityState !== 'hidden' : document.hasFocus();
      if (shouldPoll) readIfOlder([liveFolder], interval - TIMER_JITTER_MS);
    }, interval);
    return () => clearInterval(timer);
  }, [isEnabled, liveFolder, liveHasPending, readIfOlder]);

  useEffect(() => {
    if (!isEnabled) return;
    const onReturn = () => {
      if (liveFolder && liveHasPending) readIfOlder([liveFolder], TURN_REFRESH_MS);
      readOlderThan(FOCUS_REFRESH_MS);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') onReturn();
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [isEnabled, liveFolder, liveHasPending, readIfOlder, readOlderThan]);

  // A folder that holds fewer busy sessions than before had a turn end there.
  const busyKey = [...busyFolders].sort().join('\n');
  const seenBusy = useRef(countsOf(busyFolders));
  useEffect(() => {
    const now = countsOf(busyKey ? busyKey.split('\n') : []);
    const ended = [...seenBusy.current].filter(([folder, count]) => (now.get(folder) ?? 0) < count).map(([folder]) => folder);
    seenBusy.current = now;
    if (isEnabled && ended.length > 0) readIfOlder(ended, TURN_REFRESH_MS);
  }, [busyKey, isEnabled, readIfOlder]);

  // A new PR URL or branch recorded by the active agent triggers an immediate read, bypassing cooldowns.
  // Switching to a different session in the same folder updates the baseline without triggering an extra poll.
  const seenLive = useRef({ sessionId: liveSessionId, key: liveRefreshKey });
  useEffect(() => {
    const prev = seenLive.current;
    seenLive.current = { sessionId: liveSessionId, key: liveRefreshKey };
    if (
      isEnabled &&
      liveFolder &&
      liveRefreshKey &&
      prev.sessionId === liveSessionId &&
      prev.key !== undefined &&
      liveRefreshKey !== prev.key
    ) {
      read(liveFolder);
    }
  }, [isEnabled, liveFolder, liveSessionId, liveRefreshKey, read]);

  return isEnabled ? folders : NONE;
}
