import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { createPtyOutputStore, type PtyOutputStore } from '../lib/pty-output-store';
import { errorMessage } from '../lib/files';

export interface WorkspaceTerminalTab {
  id: string;
  /** The canonical folder the backend started the shell in, which can differ from the path the UI opened it with. */
  folderPath: string;
  /** 1-based, per folder; kept while the tab is open, so closing tab 1 does not rename tab 2. */
  number: number;
  /** The shell's program name ("zsh"), which names the tab. */
  shell: string;
  status: 'live' | 'exited';
}

export interface WorkspaceTerminals {
  output: PtyOutputStore;
  /** A folder's tabs, oldest first. */
  tabsFor: (folderPath: string) => WorkspaceTerminalTab[];
  /** The selected tab for `folderPath`, falling back to the newest tab in that folder. */
  activeTabFor: (folderPath: string) => WorkspaceTerminalTab | undefined;
  /** Selects `tabId` as the active tab for `folderPath`. */
  selectTab: (folderPath: string, tabId: string) => void;
  /** Whether the shell PTY for `id` has enabled bracketed paste mode (`\x1b[?2004h`). */
  hasBracketedPaste: (id: string) => boolean;
  /** Resolves once `id` emits any output chunk (or after `timeoutMs`). */
  waitForOutput: (id: string, timeoutMs: number) => Promise<void>;
  /** Resolves `true` once `id` enables bracketed paste mode, or `false` on timeout/close. */
  waitForBracketedPaste: (id: string, timeoutMs: number) => Promise<boolean>;
  /** Shells still running in any folder: what an app restart would end. */
  liveCount: number;
  /** The new tab's id, or null when the shell could not be opened (the user was told). */
  open: (folderPath: string) => Promise<string | null>;
  close: (id: string) => void;
  closeFolder: (folderPath: string) => void;
  send: (id: string, data: string) => void;
  resize: (id: string, cols: number, rows: number) => void;
}

type WorkspaceTerminalEvent =
  | { terminalId: string; kind: 'output'; data: string }
  | { terminalId: string; kind: 'exit'; exitCode: number | null };

/** What `workspace_terminal_open` answers: the shell's id, the canonical folder it runs in, and the shell's name. */
interface OpenedTerminal {
  id: string;
  folder: string;
  shell?: string;
}

const NO_TABS: WorkspaceTerminalTab[] = [];
const BRACKETED_PASTE_ON = '\x1b[?2004h';
const BRACKETED_PASTE_OFF = '\x1b[?2004l';
/** How many closed ids stay guarded against their late events. */
const MAX_CLOSED_TERMINALS = 500;

/** A path without trailing slashes, so `/w/a/` and `/w/a` are one folder. The root stays `/`. */
function normalizePath(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  return trimmed === '' && path.startsWith('/') ? '/' : trimmed;
}

/**
 * The shells opened in workspace folders. A shell lives in a backend PTY; its
 * screen goes to an output store that the terminal replays, so output never
 * touches React state. Only open, close and exit change the tabs.
 */
export function useWorkspaceTerminals(onNotice: (message: string) => void): WorkspaceTerminals {
  const [tabs, setTabs] = useState<WorkspaceTerminalTab[]>(NO_TABS);
  const [activeByFolder, setActiveByFolder] = useState<Record<string, string>>({});
  const [output] = useState<PtyOutputStore>(() => createPtyOutputStore());
  // Mirrors of the state, so events and quick successive opens see the latest value synchronously.
  const tabsRef = useRef<WorkspaceTerminalTab[]>(NO_TABS);
  const activeByFolderRef = useRef<Record<string, string>>({});
  const closedRef = useRef<Set<string>>(new Set());
  // A shell can exit before `open` resolves and there is no tab to mark yet, so exits are remembered by id.
  const exitedRef = useRef<Set<string>>(new Set());
  const outputSeenRef = useRef<Set<string>>(new Set());
  const bracketedPasteRef = useRef<Map<string, boolean>>(new Map());
  // The last bytes of each shell's output, so a paste-mode sequence split across two chunks is still seen.
  const pasteTailRef = useRef<Map<string, string>>(new Map());
  const goneNoticedRef = useRef<Set<string>>(new Set());
  const outputWaitersRef = useRef<Map<string, Set<() => void>>>(new Map());
  const pasteWaitersRef = useRef<Map<string, Set<(enabled: boolean) => void>>>(new Map());
  // The canonical folder the backend gave for each normalized path the UI opened a shell with, so every
  // spelling of a folder (trailing slash, symlink) finds the same tabs.
  const foldersRef = useRef<Map<string, string>>(new Map());
  const onNoticeRef = useRef(onNotice);

  useEffect(() => {
    onNoticeRef.current = onNotice;
  }, [onNotice]);

  const commit = useCallback((next: WorkspaceTerminalTab[]) => {
    tabsRef.current = next;
    setTabs(next);
  }, []);

  const resolveOutputWaiters = useCallback((id: string) => {
    const waiters = outputWaitersRef.current.get(id);
    if (!waiters) return;
    outputWaitersRef.current.delete(id);
    for (const done of waiters) done();
  }, []);

  const resolvePasteWaiters = useCallback((id: string, enabled: boolean) => {
    const waiters = pasteWaitersRef.current.get(id);
    if (!waiters) return;
    pasteWaitersRef.current.delete(id);
    for (const done of waiters) done(enabled);
  }, []);

  useEffect(() => {
    // `unlisten` resolves later, so under StrictMode the first listener can outlive its effect.
    let disposed = false;
    const unlisten = listen<WorkspaceTerminalEvent>('workspace-terminal', ({ payload }) => {
      if (disposed || closedRef.current.has(payload.terminalId)) return;
      if (payload.kind === 'output') {
        output.append(payload.terminalId, payload.data);
        outputSeenRef.current.add(payload.terminalId);
        resolveOutputWaiters(payload.terminalId);
        // A sequence can straddle two chunks: look at the tail of the last one with this one.
        const tail = pasteTailRef.current.get(payload.terminalId) ?? '';
        const combined = tail + payload.data;
        const onIdx = combined.lastIndexOf(BRACKETED_PASTE_ON);
        const offIdx = combined.lastIndexOf(BRACKETED_PASTE_OFF);
        if (onIdx !== -1 || offIdx !== -1) {
          const enabled = onIdx > offIdx;
          bracketedPasteRef.current.set(payload.terminalId, enabled);
          if (enabled) resolvePasteWaiters(payload.terminalId, true);
        }
        pasteTailRef.current.set(
          payload.terminalId,
          combined.slice(-(Math.max(BRACKETED_PASTE_ON.length, BRACKETED_PASTE_OFF.length) - 1)),
        );
        return;
      }
      exitedRef.current.add(payload.terminalId);
      outputSeenRef.current.delete(payload.terminalId);
      pasteTailRef.current.delete(payload.terminalId);
      // The shell sends nothing more, so it no longer needs the late-event guard.
      closedRef.current.delete(payload.terminalId);
      resolveOutputWaiters(payload.terminalId);
      resolvePasteWaiters(payload.terminalId, false);
      if (tabsRef.current.some((tab) => tab.id === payload.terminalId)) {
        commit(
          tabsRef.current.map((tab) => (tab.id === payload.terminalId ? { ...tab, status: 'exited' } : tab)),
        );
      }
    });
    return () => {
      disposed = true;
      void unlisten.then((stop) => stop());
    };
  }, [output, commit, resolveOutputWaiters, resolvePasteWaiters]);

  const canonicalFolder = useCallback((path: string) => {
    const normalized = normalizePath(path);
    return foldersRef.current.get(normalized) ?? normalized;
  }, []);

  const open = useCallback(
    async (path: string) => {
      let opened: OpenedTerminal;
      try {
        opened = await invoke<OpenedTerminal>('workspace_terminal_open', { path });
      } catch (error) {
        onNoticeRef.current(`Could not open a terminal: ${errorMessage(error)}`);
        return null;
      }
      const { id, folder } = opened;
      const shell = typeof opened.shell === 'string' && opened.shell !== '' ? opened.shell : 'shell';
      foldersRef.current.set(normalizePath(path), folder);
      const inFolder = tabsRef.current.filter((tab) => tab.folderPath === folder);
      const number = inFolder.reduce((highest, tab) => Math.max(highest, tab.number), 0) + 1;
      const status = exitedRef.current.has(id) ? 'exited' : 'live';
      commit([...tabsRef.current, { id, folderPath: folder, number, status, shell }]);
      return id;
    },
    [commit],
  );

  const close = useCallback(
    (id: string) => {
      closedRef.current.add(id);
      // Bounded: an id stays guarded against its late events, but the set cannot grow forever.
      if (closedRef.current.size > MAX_CLOSED_TERMINALS) {
        const oldest = closedRef.current.values().next().value;
        if (oldest !== undefined) closedRef.current.delete(oldest);
      }
      exitedRef.current.delete(id);
      outputSeenRef.current.delete(id);
      bracketedPasteRef.current.delete(id);
      pasteTailRef.current.delete(id);
      goneNoticedRef.current.delete(id);
      resolveOutputWaiters(id);
      resolvePasteWaiters(id, false);
      output.forget(id);
      commit(tabsRef.current.filter((tab) => tab.id !== id));
      // The shell may be ended even when this fails, so the tab goes either way.
      void invoke('workspace_terminal_close', { id }).catch(() => {});
    },
    [output, commit, resolveOutputWaiters, resolvePasteWaiters],
  );

  const closeFolder = useCallback(
    (path: string) => {
      const folder = canonicalFolder(path);
      for (const tab of tabsRef.current.filter((candidate) => candidate.folderPath === folder)) close(tab.id);
    },
    [close, canonicalFolder],
  );

  const tabsFor = useCallback(
    (path: string) => {
      const folder = canonicalFolder(path);
      const inFolder = tabs.filter((tab) => tab.folderPath === folder);
      return inFolder.length === 0 ? NO_TABS : inFolder;
    },
    [tabs, canonicalFolder],
  );

  const selectTab = useCallback(
    (path: string, tabId: string) => {
      const folder = canonicalFolder(path);
      activeByFolderRef.current = { ...activeByFolderRef.current, [folder]: tabId };
      setActiveByFolder((current) => (current[folder] === tabId ? current : { ...current, [folder]: tabId }));
    },
    [canonicalFolder],
  );

  const activeTabFor = useCallback(
    (path: string) => {
      const folder = canonicalFolder(path);
      const inFolder = tabs.filter((tab) => tab.folderPath === folder);
      if (inFolder.length === 0) return undefined;
      const wantedId = activeByFolder[folder] ?? activeByFolderRef.current[folder];
      return (wantedId ? inFolder.find((tab) => tab.id === wantedId) : undefined) ?? inFolder[inFolder.length - 1];
    },
    [activeByFolder, canonicalFolder, tabs],
  );

  const hasBracketedPaste = useCallback((id: string) => bracketedPasteRef.current.get(id) === true, []);

  const waitForOutput = useCallback((id: string, timeoutMs: number): Promise<void> => {
    if (outputSeenRef.current.has(id) || closedRef.current.has(id) || exitedRef.current.has(id)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        outputWaitersRef.current.get(id)?.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      let set = outputWaitersRef.current.get(id);
      if (!set) {
        set = new Set();
        outputWaitersRef.current.set(id, set);
      }
      set.add(finish);
    });
  }, []);

  const waitForBracketedPaste = useCallback((id: string, timeoutMs: number): Promise<boolean> => {
    if (bracketedPasteRef.current.get(id) === true) return Promise.resolve(true);
    if (closedRef.current.has(id) || exitedRef.current.has(id)) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (enabled: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pasteWaitersRef.current.get(id)?.delete(finish);
        resolve(enabled);
      };
      const timer = setTimeout(() => finish(bracketedPasteRef.current.get(id) === true), timeoutMs);
      let set = pasteWaitersRef.current.get(id);
      if (!set) {
        set = new Set();
        pasteWaitersRef.current.set(id, set);
      }
      set.add(finish);
    });
  }, []);

  // A shell that can no longer take input is not running: say so once, and stop showing it as live.
  const markGone = useCallback((id: string) => {
    if (!tabsRef.current.some((tab) => tab.id === id)) return;
    commit(tabsRef.current.map((tab) => (tab.id === id ? { ...tab, status: 'exited' } : tab)));
    if (goneNoticedRef.current.has(id)) return;
    goneNoticedRef.current.add(id);
    onNoticeRef.current('That shell has stopped.');
  }, [commit]);

  // Keystrokes and a resize can fail only when the PTY is gone; the exit event may still be on its way.
  const send = useCallback((id: string, data: string) => {
    void invoke('send_input', { sessionId: id, data }).catch(() => markGone(id));
  }, [markGone]);

  const resize = useCallback((id: string, cols: number, rows: number) => {
    // A resize is also sent while a shell is ending, so a failure here is not news; its exit arrives on its own.
    void invoke('resize_session', { sessionId: id, cols, rows }).catch(() => {});
  }, []);

  const liveCount = useMemo(() => tabs.filter((tab) => tab.status === 'live').length, [tabs]);

  return useMemo(
    () => ({
      output,
      tabsFor,
      activeTabFor,
      selectTab,
      hasBracketedPaste,
      waitForOutput,
      waitForBracketedPaste,
      liveCount,
      open,
      close,
      closeFolder,
      send,
      resize,
    }),
    [
      output,
      tabsFor,
      activeTabFor,
      selectTab,
      hasBracketedPaste,
      waitForOutput,
      waitForBracketedPaste,
      liveCount,
      open,
      close,
      closeFolder,
      send,
      resize,
    ],
  );
}
