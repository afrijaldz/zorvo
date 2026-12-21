import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { parseAuthRequired } from '../lib/acp-auth';
import { ELICITATION_GONE, ELICITATION_UNDELIVERED, toElicitationCard, withoutKeys } from '../lib/acp-elicitation';
import { createId } from '../lib/ids';
import type { ElicitationAnswer, ElicitationCard } from '../types';
import type { LoginOutcome } from './useTerminalSignIn';

interface LoginAttempt {
  authId: string;
  unlisten?: UnlistenFn;
}

interface LoginPage extends ElicitationCard {
  busy?: boolean;
  error?: string;
}

type LoginResult = LoginOutcome & { connectionSignedIn?: true };
const CANCELLED: LoginResult = { ok: false, cancelled: true, reason: 'Sign-in cancelled' };

const respond = (sessionId: string, key: string, action: ElicitationAnswer['action']) =>
  invoke<void>('acp_respond_elicitation', { sessionId, key, action, content: null });

/** A login has a separate request scope and never enters a session or its transcript. */
export function useAcpLogin() {
  const active = useRef<LoginAttempt | null>(null);
  const [pages, setPages] = useState<LoginPage[]>([]);
  // A second click or an agent cancellation can arrive before React renders.
  const currentPages = useRef(pages);
  const updatePages = useCallback((change: (prev: LoginPage[]) => LoginPage[]) => {
    currentPages.current = change(currentPages.current);
    setPages(currentPages.current);
  }, []);
  const [signedIn, setSignedIn] = useState<{ profileId: string; cwd: string }>();
  const forgetSignIn = useCallback((profileId: string) => {
    setSignedIn((prev) => prev?.profileId === profileId ? undefined : prev);
  }, []);

  const cancel = useCallback(() => {
    const attempt = active.current;
    if (!attempt) return;
    active.current = null;
    updatePages(() => []);
    // Until the listener is ready, run hasn't dispatched acp_authenticate.
    if (attempt.unlisten) {
      attempt.unlisten();
      // A login that already settled has nothing left to cancel.
      void invoke('acp_cancel_authentication', { authId: attempt.authId }).catch(() => {});
    }
  }, [updatePages]);
  useEffect(() => cancel, [cancel]);

  const receive = useCallback((authId: string, payload: Record<string, unknown>) => {
    if (active.current?.authId !== authId || payload?.sessionId !== authId) return;
    const { key, kind, request } = payload;
    if (typeof key !== 'string' || !key) return;
    if (kind === 'elicitation-cancelled' || kind === 'elicitation-complete') {
      updatePages((prev) => prev.filter((p) => p.key !== key));
      return;
    }
    if (kind !== 'elicitation') return;
    const page = toElicitationCard(authId, key, request, Date.now());
    // Agents own credentials. Login never collects a form answer.
    if (page?.mode !== 'url') {
      void respond(authId, key, 'cancel').catch(() => {
        if (active.current?.authId === authId) cancel();
      });
      return;
    }
    updatePages((prev) => prev.some((p) => p.key === key) ? prev : [...prev, page]);
  }, [cancel, updatePages]);

  const run = useCallback(async (profileId: string, cwd: string, methodId: string, agentName: string): Promise<LoginResult> => {
    cancel();
    const authId = `auth:${createId('login')}`;
    active.current = { authId };
    try {
      // The first URL can arrive while auth/login is being written.
      const unlisten = await listen<Record<string, unknown>>('acp-auth-event', ({ payload }) => receive(authId, payload));
      if (active.current?.authId !== authId) {
        unlisten();
        return CANCELLED;
      }
      active.current = { authId, unlisten };
      const result = await invoke<{ protocol?: string } | null>('acp_authenticate', { profileId, cwd, methodId, authId });
      if (active.current?.authId !== authId) return CANCELLED;
      if (result?.protocol === 'v2') {
        setSignedIn({ profileId, cwd });
        return { ok: true, connectionSignedIn: true };
      }
      return { ok: true };
    } catch (error) {
      if (active.current?.authId !== authId) return CANCELLED;
      const methods = parseAuthRequired(error);
      return methods
        ? { ok: false, reason: `${agentName} no longer offers this sign-in`, methods }
        : { ok: false, reason: String(error) };
    } finally {
      if (active.current?.authId === authId) {
        active.current.unlisten?.();
        active.current = null;
        updatePages(() => []);
      }
    }
  }, [cancel, receive, updatePages]);

  const actOnPage = async (key: string, answer?: ElicitationAnswer) => {
    const page = pages.find((p) => p.key === key);
    if (!page || page.busy || page.sessionId !== active.current?.authId) return;
    // Only the exact page shown to the user can still be answered.
    if (!currentPages.current.includes(page)) return;
    const { sessionId } = page;
    const update = (change: (p: LoginPage) => LoginPage | null) => {
      updatePages((prev) => prev.flatMap((p) => p.key === key && p.sessionId === sessionId ? change(p) ?? [] : p));
    };
    update((p) => ({ ...p, busy: true, error: undefined }));
    try {
      if (answer) await respond(sessionId, key, answer.action);
      else await invoke('acp_reopen_elicitation_url', { sessionId, key });
      update((p) => answer && answer.action !== 'accept'
        ? null
        : { ...withoutKeys(p, ['url']), status: 'opened', busy: false });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (reason === ELICITATION_GONE || reason === ELICITATION_UNDELIVERED) update(() => null);
      else update((p) => ({ ...p, busy: false, error: 'Could not complete the request. Try again or cancel sign-in.' }));
    }
  };

  return { run, cancel, signedIn, forgetSignIn, pages, actOnPage };
}
