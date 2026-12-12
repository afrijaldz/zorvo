import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  formatTerminalPayload,
  TERMINAL_FOCUS,
  TERMINAL_RUN,
  type TerminalFocusDetail,
  type TerminalRunDetail,
} from "../lib/terminal-run";
import type { WorkspaceTerminals } from "./useWorkspaceTerminals";
import { requestTerminalFocus } from "../lib/terminal-run";

const NEW_SHELL_OUTPUT_WAIT_MS = 600;
const NEW_SHELL_PASTE_WAIT_MS = 1_500;
const PASTE_FALLBACK_NOTICE = "Copied command — paste it in the terminal to run.";

export interface UseTerminalRunHandlerInput {
  /** Active session's working directory (`session.cwd`), matching `TerminalDrawer`. */
  folderPath: string | undefined;
  terminals: WorkspaceTerminals;
  /** Opens the Inspector and switches to its Terminal tab. */
  openTerminalTab: () => void;
  /** Starts the folder's first shell through the caller's single-flight guard. */
  startFirstShell: (folderPath: string) => Promise<string | null>;
  onNotice: (message: string) => void;
}

/**
 * Listens for chat shell-block Run (`▷`) and Show terminal (`>_`) events in the main window.
 * Reuses the active live shell when idle at its prompt, or opens a fresh shell when none exists
 * or a foreground process is running.
 */
export function useTerminalRunHandler({
  folderPath,
  terminals,
  openTerminalTab,
  startFirstShell,
  onNotice,
}: UseTerminalRunHandlerInput): void {
  const latest = useRef({ folderPath, terminals, openTerminalTab, startFirstShell, onNotice });
  useEffect(() => {
    latest.current = { folderPath, terminals, openTerminalTab, startFirstShell, onNotice };
  }, [folderPath, terminals, openTerminalTab, startFirstShell, onNotice]);
  // The terminal this handler just put in front: its focus request must not reopen the tab again.
  const justLaunchedRef = useRef<string | null>(null);
  // One Run per folder at a time: two in the same tick would both see the shell idle and
  // write to it, so the second waits for the first to be sent.
  const chainsRef = useRef(new Map<string, Promise<void>>());

  useEffect(() => {
    const onRun = (event: Event) => {
      const detail = (event as CustomEvent<TerminalRunDetail>).detail;
      if (!detail?.command) return;
      const { folderPath: folder, terminals: terms, openTerminalTab: showTab, startFirstShell: startFirst, onNotice: notify } =
        latest.current;
      if (!folder) {
        notify("Open a project folder first to run this in a terminal.");
        return;
      }

      const previous = chainsRef.current.get(folder) ?? Promise.resolve();
      const run = previous.then(async () => {
        showTab();
        const existingTabs = terms.tabsFor(folder);
        const active = terms.activeTabFor(folder);
        let terminalId: string | null = null;
        let isNewShell = false;

        if (active && active.status === "live") {
          const isBusy = await invoke<boolean>("workspace_terminal_is_busy", { id: active.id }).catch(() => true);
          if (!isBusy) terminalId = active.id;
        }

        if (!terminalId) {
          terminalId = existingTabs.length === 0 ? await startFirst(folder) : await terms.open(folder);
          isNewShell = true;
        } else {
          // A job may have started between the check and the send: a shell that is busy now gets a fresh one.
          const isBusyNow = await invoke<boolean>("workspace_terminal_is_busy", { id: terminalId }).catch(() => true);
          if (isBusyNow) {
            terminalId = await terms.open(folder);
            isNewShell = true;
          }
        }
        if (!terminalId) return;

        terms.selectTab(folder, terminalId);
        // The terminal is now the one on screen: put the caret in it, so Enter and typing work at once.
        justLaunchedRef.current = terminalId;
        requestTerminalFocus(terminalId);
        // The focus event is handled in this tick; a request nobody took must not swallow a later click.
        setTimeout(() => {
          if (justLaunchedRef.current === terminalId) justLaunchedRef.current = null;
        }, 0);
        detail.onLaunched?.(terminalId);

        if (detail.execute) {
          if (isNewShell) await terms.waitForOutput(terminalId, NEW_SHELL_OUTPUT_WAIT_MS);
          terms.send(terminalId, formatTerminalPayload(detail.command, true));
          return;
        }

        const hasPaste =
          terms.hasBracketedPaste(terminalId) ||
          (isNewShell ? await terms.waitForBracketedPaste(terminalId, NEW_SHELL_PASTE_WAIT_MS) : false);
        if (hasPaste) {
          terms.send(terminalId, formatTerminalPayload(detail.command, false));
          return;
        }

        try {
          await navigator?.clipboard?.writeText(detail.command);
        } catch {
          // Best-effort copy; still notify the user.
        }
        notify(PASTE_FALLBACK_NOTICE);
      });
      const tracked = run.catch(() => undefined);
      chainsRef.current.set(folder, tracked);
      void tracked.finally(() => {
        if (chainsRef.current.get(folder) === tracked) chainsRef.current.delete(folder);
      });
    };

    const onFocus = (event: Event) => {
      const detail = (event as CustomEvent<TerminalFocusDetail>).detail;
      if (!detail?.terminalId) return;
      const { folderPath: folder, terminals: terms, openTerminalTab: showTab } = latest.current;
      if (!folder) return;
      // The Run above already showed the tab; only a click on Show terminal shows it here.
      if (justLaunchedRef.current === detail.terminalId) {
        justLaunchedRef.current = null;
      } else {
        showTab();
      }
      if (terms.tabsFor(folder).some((tab) => tab.id === detail.terminalId)) {
        terms.selectTab(folder, detail.terminalId);
      }
    };

    window.addEventListener(TERMINAL_RUN, onRun);
    window.addEventListener(TERMINAL_FOCUS, onFocus);
    return () => {
      window.removeEventListener(TERMINAL_RUN, onRun);
      window.removeEventListener(TERMINAL_FOCUS, onFocus);
    };
  }, []);
}
