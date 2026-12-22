import { useCallback, useRef, type RefObject } from 'react';
import { useAcpLogin } from './useAcpLogin';
import { useAgentAuth, type AgentAuth, type AuthRequest } from './useAgentAuth';
import { useLatest } from './useLatest';
import { useTerminalSignIn } from './useTerminalSignIn';
import type { FirstMessage } from './session-engine/useAcpEngine';
import type { ComposerHandle } from '../components/ComposerDock';
import type { AuthMethod } from '../lib/acp-auth';
import { SIGN_IN_RUNNING_NOTICE } from '../lib/agent-sign-in';
import { checkSignIn, refreshLoginEnv } from '../lib/sign-in-check';
import type { AgentProfile, Session } from '../types';

/** An agent and the methods it offers, for a sign-in started from outside the draft (Settings). */
export type SignInStart = Pick<AuthRequest, 'profileId' | 'cwd' | 'methods'>;

export interface AgentSignInDeps {
  agents: AgentProfile[];
  composerRef: RefObject<ComposerHandle | null>;
  activeSessionIdRef: { readonly current: string | undefined };
  /** Resolves to false when the message did not go out, for a reason other than a sign-in. */
  retryAfterSignIn: (sessionId: string, message: FirstMessage) => Promise<boolean>;
  /** Puts a message back in the composer of the session it was written for, or keeps it until it can go there. */
  onRestore: (sessionId: string, text: string, attachments?: readonly string[]) => void;
  /** The composer holds another session's comments, so this session's message must not join them. */
  isHeldFor: (sessionId: string) => boolean;
  /** The agent said it needs a sign-in. */
  onSignInNeeded?: (profileId: string) => void;
  /** Someone was seen signed in to the agent. */
  onSignedIn?: (profileId: string) => void;
  /** A refusal could not open its sign-in panel because another agent's sign-in is running. */
  onSignInBlocked?: (message: string) => void;
  /** A sign-in ended with the session on screen and its composer no longer holding the refused message: it is the user's now. */
  onRefusedMessageChanged?: (sessionId: string) => void;
}

/**
 * Signs in to an agent that refused to work without it: in the agent itself
 * or through its terminal login, then asks the agent whether it took, and
 * sends the refused message again when it still waits untouched in its own
 * session's composer.
 */
export function useAgentSignIn(deps: AgentSignInDeps) {
  const { authRequest, requestSignIn: openPanel, dismiss: closePanel, setStatus, stopSigningIn } = useAgentAuth();
  const terminal = useTerminalSignIn();
  const closeTerminal = terminal.close;
  const agentLogin = useAcpLogin();
  const cancelAgentLogin = agentLogin.cancel;
  // Read when a sign-in ends, renders after it began.
  const depsRef = useLatest(deps);
  // The sign-in under way: one that was cancelled, dismissed or replaced by another request no longer acts.
  const attemptRef = useRef<object | null>(null);

  // Read when a request comes in, renders after the one it may replace was shown.
  const currentRequestRef = useLatest(authRequest);

  const requestSignIn = useCallback<AgentAuth['requestSignIn']>(
    (profileId, cwd, methods, pending, isOutside) => {
      const current = currentRequestRef.current;
      const isOtherAgentSigningIn =
        current !== null && current.profileId !== profileId && (current.status === 'signing-in' || current.status === 'checking');
      depsRef.current.onSignInNeeded?.(profileId);
      // Another agent's login that is running is not cut off: this agent is asked again the next time it refuses.
      if (isOtherAgentSigningIn) return false;
      attemptRef.current = null;
      // A login of the request this one replaces ends with it, and so does its dialog.
      cancelAgentLogin();
      closeTerminal();
      openPanel(profileId, cwd, methods, pending, isOutside);
      return true;
    },
    [cancelAgentLogin, closeTerminal, openPanel, depsRef, currentRequestRef],
  );

  const dismiss = useCallback(() => {
    attemptRef.current = null;
    cancelAgentLogin();
    closePanel();
  }, [cancelAgentLogin, closePanel]);

  /** The dialog's Cancel or Close: stops the login, or stops waiting for it, and sends nothing. */
  const cancel = useCallback(() => {
    attemptRef.current = null;
    cancelAgentLogin();
    closeTerminal();
    stopSigningIn();
  }, [cancelAgentLogin, closeTerminal, stopSigningIn]);

  /** The agent refused: puts the message back in its session's composer (when active) and opens the panel. */
  const handBack = useCallback(
    (session: Pick<Session, 'id' | 'profileId' | 'cwd'>, methods: AuthMethod[], unsent?: FirstMessage) => {
      const { composerRef, activeSessionIdRef, isHeldFor } = depsRef.current;
      const composer = composerRef.current;
      // The composer on screen may be another session's by now: the message goes back only into its own.
      const isRestored =
        unsent !== undefined && composer !== null && session.id === activeSessionIdRef.current && !isHeldFor(session.id);
      if (isRestored) composer.giveBack(unsent.text, unsent.attachments);
      // Not on screen, or the composer holds another session's comments: the message waits, and is not sent on its own after the sign-in.
      else if (unsent) depsRef.current.onRestore(session.id, unsent.text, unsent.attachments);
      const pending = isRestored
        ? { sessionId: session.id, text: unsent.text, attachments: unsent.attachments }
        : undefined;
      // The message is back in the composer either way; when no panel opens, the user is told why.
      if (!requestSignIn(session.profileId, session.cwd, methods, pending)) depsRef.current.onSignInBlocked?.(SIGN_IN_RUNNING_NOTICE);
    },
    [depsRef, requestSignIn],
  );

  /** Sends a refused message in a fresh agent; one that does not go out comes back to its session. */
  const resend = (sessionId: string, { text, attachments }: FirstMessage) => {
    void depsRef.current.retryAfterSignIn(sessionId, { text, attachments }).then((isHandled) => {
      if (!isHandled) depsRef.current.onRestore(sessionId, text, attachments);
    });
  };

  // The request a session's message went out on while that request, another session's, stayed in the slot.
  // Matched by AuthRequest identity: any setStatus makes a new object, so the guard covers this exact slot state only.
  const resentOnRef = useRef(new Map<string, AuthRequest>());

  /**
   * A refusal kept away from the composer, now that its session is on screen. The agent's own sign-in
   * may have gone on meanwhile: one that took sends the message, and one still running is not started over.
   */
  const handBackKept = (session: Pick<Session, 'id' | 'profileId' | 'cwd'>, methods: AuthMethod[], unsent?: FirstMessage) => {
    const current = currentRequestRef.current;
    const request = current?.profileId === session.profileId ? current : null;
    // Refused again since: this sign-in did not hold for the session, and sending once more would never end.
    const wasResentOnIt = resentOnRef.current.get(session.id) === request;
    const connection = agentLogin.signedIn;
    const canRetry = connection?.profileId !== session.profileId || connection.cwd === session.cwd;
    if (request?.status === 'signed-in' && canRetry && unsent && !wasResentOnIt) {
      // The slot may be waiting on another session's message: that request stays.
      if (!request.pending || request.pending.sessionId === session.id) dismiss();
      else resentOnRef.current.set(session.id, request);
      const composer = depsRef.current.composerRef.current;
      // One composer stays up across a sidebar switch, so it may hold another session's text: only this message goes.
      if (composer?.holdsRestored(unsent)) composer.clear();
      resend(session.id, unsent);
    } else if (request?.status === 'signing-in' || request?.status === 'checking') {
      if (unsent) depsRef.current.onRestore(session.id, unsent.text, unsent.attachments);
    } else {
      handBack(session, methods, unsent);
    }
  };

  /** Runs the method in the agent, or its login in a terminal. */
  const runMethod = async ({ profileId, cwd }: AuthRequest, method: AuthMethod, agentName: string) => {
    if (method.kind === 'agent') return agentLogin.run(profileId, cwd, method.id, agentName);
    // A failed login's dialog gives way to the new one.
    terminal.close();
    return terminal.run({ profileId, cwd, agentName, method });
  };

  /**
   * Sends the refused message again, but only into its own session and only as
   * the user left it. A message that still does not go out comes back.
   */
  const sendRefused = (pending: AuthRequest['pending']) => {
    const { composerRef, activeSessionIdRef, isHeldFor } = depsRef.current;
    const composer = composerRef.current;
    if (!pending || activeSessionIdRef.current !== pending.sessionId || isHeldFor(pending.sessionId) || !composer?.holdsRestored(pending)) return false;
    composer.clear();
    dismiss();
    resend(pending.sessionId, pending);
    return true;
  };

  const signInWith = async (
    methodId: string,
    request: AuthRequest | null = authRequest,
    settings?: { agentPending?: AuthRequest['pending'] },
  ) => {
    const method = request?.methods.find((m) => m.id === methodId);
    if (!request || !method || method.kind === 'explain') return;
    const attempt = {};
    attemptRef.current = attempt;
    const isCurrent = () => attemptRef.current === attempt;
    setStatus('signing-in');
    const agentName = depsRef.current.agents.find((a) => a.id === request.profileId)?.name ?? request.profileId;

    const outcome = await runMethod(request, method, agentName);
    if (!isCurrent()) return;
    if (!outcome.ok) {
      if (outcome.cancelled) setStatus('idle');
      else setStatus('failed', outcome.reason, outcome.methods);
      return;
    }

    // A v2 login can be valid only on its own connection. A fresh probe could
    // falsely report signed out before the refused message gets its retry.
    if ('connectionSignedIn' in outcome && outcome.connectionSignedIn) {
      attemptRef.current = null;
      finishSignedIn(request, true, !!settings);
      return;
    }
    // A setup runs in the same dialog as a terminal sign-in, which shows the check and its result.
    const isInDialog = method.kind === 'terminal' || method.kind === 'setup';
    if (isInDialog) terminal.showChecking();
    const check = await checkSignIn(request.profileId, request.cwd);
    if (!isCurrent()) return;
    attemptRef.current = null;
    if (check === 'signed-out') {
      const reason = `${agentName} still says you are signed out`;
      if (isInDialog) terminal.fail(reason);
      setStatus('failed', reason);
      return;
    }
    // V1 and terminal logins keep the existing agent-wide retry, including worktrees.
    agentLogin.forgetSignIn(request.profileId);
    const checked = settings?.agentPending ? { ...request, pending: settings.agentPending } : request;
    finishSignedIn(checked, check === 'signed-in', !!settings);
  };

  /**
   * The sign-in is taken as done: closes the login and sends the refused message again. The agent is
   * remembered as signed in only when it showed someone (`isSeen`), not when it just could not be asked.
   */
  const finishSignedIn = (request: AuthRequest, isSeen: boolean, isQuiet = false) => {
    if (isSeen) depsRef.current.onSignedIn?.(request.profileId);
    terminal.close();
    // The composer takes focus: the dialog's opener, the panel's button, is gone by now. A sign-in
    // started in Settings leaves focus there, for the row to take.
    if (!isQuiet) depsRef.current.composerRef.current?.focus();
    if (sendRefused(request.pending)) return;
    setStatus('signed-in');
    const { composerRef, activeSessionIdRef, isHeldFor, onRefusedMessageChanged } = depsRef.current;
    const { pending } = request;
    if (pending && pending.sessionId === activeSessionIdRef.current && composerRef.current && !isHeldFor(pending.sessionId)) {
      onRefusedMessageChanged?.(pending.sessionId);
    }
  };

  const lastStartRef = useRef<{ start: SignInStart; methodId: string } | null>(null);

  /** Signs in to an agent from Settings: the same login as the draft's panel, for the methods the row shows. */
  const startSignIn = (start: SignInStart, methodId: string): boolean => {
    // A connection-scoped login in another workspace cannot authorize this retry.
    const current = currentRequestRef.current;
    const agentPending = current?.profileId === start.profileId ? current.pending : undefined;
    const pending = current?.cwd === start.cwd ? agentPending : undefined;
    // Without its request (refused while another agent signs in) no login may run.
    if (!requestSignIn(start.profileId, start.cwd, start.methods, pending, true)) return false;
    lastStartRef.current = { start, methodId };
    void signInWith(methodId, { ...start, status: 'idle', isOutside: true, pending }, { agentPending });
    return true;
  };

  /** The login dialog's Try again, for a sign-in started with `startSignIn`. */
  const retryStart = () => {
    const last = lastStartRef.current;
    if (last) startSignIn(last.start, last.methodId);
  };

  /**
   * Asks the agent again, for a sign-in made outside the app (a key in the shell, a terminal). The
   * login shell's environment is read afresh first: a key exported after Zorvo started is only seen then.
   */
  const recheck = async () => {
    const request = authRequest;
    if (!request) return;
    const attempt = {};
    attemptRef.current = attempt;
    setStatus('checking');
    await refreshLoginEnv();
    // Dismissed, cancelled or replaced while the environment was read.
    if (attemptRef.current !== attempt) return;
    const check = await checkSignIn(request.profileId, request.cwd);
    if (attemptRef.current !== attempt) return;
    attemptRef.current = null;
    if (check === 'signed-in') {
      finishSignedIn(request, true);
      return;
    }
    const agentName = depsRef.current.agents.find((a) => a.id === request.profileId)?.name ?? request.profileId;
    setStatus(
      'failed',
      check === 'signed-out' ? `${agentName} still says you are signed out` : `Could not ask ${agentName} whether you are signed in`,
    );
  };

  const auth: AgentAuth = {
    authRequest,
    requestSignIn,
    signIn: (methodId) => void signInWith(methodId),
    recheck: () => void recheck(),
    dismiss,
  };

  /** The dialog's Cancel, X or Escape: the login ends and nothing is checked. A check already under way finishes. */
  const cancelDialog = () => {
    if (terminal.dialog?.phase === 'checking') {
      terminal.close();
      return;
    }
    cancel();
  };

  /**
   * The dialog's done button (and Close once the login ended). A login or setup that still runs may already
   * be done (Qwen's setup never exits on its own), so Zorvo checks again; in any other phase it only cancels.
   */
  const closeDialog = () => {
    const phase = terminal.dialog?.phase;
    // The check is already under way (a setup the user quit lands here): only the dialog goes, the
    // check finishes and sends the message as it would have.
    if (phase === 'checking') {
      terminal.close();
      return;
    }
    cancel();
    if (phase === 'running') void recheck();
  };

  return { auth, handBack, handBackKept, cancel, cancelDialog, closeDialog, terminal, agentLogin, startSignIn, retryStart };
}
