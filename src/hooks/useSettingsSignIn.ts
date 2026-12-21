import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { parseProbeAnswer } from './useAgentProbe';
import type { AgentSignInStatus } from './useAgentSignInStatus';
import type { AuthRequest } from './useAgentAuth';
import type { useAgentSignIn } from './useAgentSignIn';
import { useLatest } from './useLatest';
import { parseAuthRequired, toAuthMethods, type AuthMethod } from '../lib/acp-auth';
import { refreshLoginEnv } from '../lib/sign-in-check';
import { hasReportedOptions, type AgentOptions, type ProbedOptions } from '../lib/acp-draft';
import { unconfirmedMessage, type SignInState } from '../lib/agent-sign-in';
import type { AgentProfile } from '../types';

/**
 * The least time between two automatic sign-in checks of one agent: each one starts the agent's
 * process, so opening and closing Settings must not do it every time.
 */
const SWEEP_INTERVAL_MS = 60_000;

/** Where a check of one agent stands. `message` is the plain-words result of a check the user asked for. */
export interface AgentCheck {
  phase: 'idle' | 'checking' | 'done' | 'signing-out' | 'sign-out-failed';
  message?: string;
  /** The message is a failure of the check itself, not an answer. */
  isFailure?: boolean;
}

const IDLE: AgentCheck = { phase: 'idle' };

/** Where an agent's Sign in again list stands: put away, reading which methods the agent offers, or shown. */
export type AgainPhase = 'closed' | 'reading' | 'open';

/** What Settings → Agents shows and does about each agent's sign-in; the app builds one. */
export interface SettingsSignIn {
  /** The folder agents are asked in; undefined until the user opened one. */
  cwd: string | undefined;
  stateOf: (profileId: string) => SignInState;
  checkOf: (profileId: string) => AgentCheck;
  /** True/false once known, undefined until the agent was asked. */
  reportsStatusOf: (profileId: string) => boolean | undefined;
  /** The sign-in methods the agent last offered. */
  methodsOf: (profileId: string) => readonly AuthMethod[];
  /** Where the agent's Sign in again list stands. Memory only; the agent's own state is not touched by it. */
  againOf: (profileId: string) => AgainPhase;
  /** Shows the agent's sign-in methods under its row, asking the agent for them (no session) when none are known. */
  openAgain: (profileId: string) => void;
  /** Puts the list away without signing in. */
  closeAgain: (profileId: string) => void;
  /** The agent's sign-in as it runs now (from a row or the new-session draft), or null. */
  requestOf: (profileId: string) => AuthRequest | null;
  /** The user's Check sign-in. */
  check: (profileId: string) => void;
  /** Runs one of the agent's methods. */
  signInWith: (profileId: string, methodId: string) => void;
  /** Available only after this agent advertised v2 authentication in the current folder. */
  signOutFor?: (profileId: string) => (() => void) | undefined;
  /** Asks agents that can say so, and were not asked lately, whether someone is signed in. Opens no session. */
  sweep: (profileIds: readonly string[]) => void;
  /** The agent whose sign-in is running now, if any: another row's sign-in waits for it. */
  busyAgentId: string | null;
  /** That agent's name, for the line that says whose sign-in runs. */
  busyAgentName?: string | null;
  /** The agent login's terminal, for a dialog drawn above Settings. */
  terminal: ReturnType<typeof useAgentSignIn>['terminal'];
  /** The login dialog's Cancel, X or Escape: ends the login and checks nothing. */
  cancelSignIn: () => void;
  /** The login dialog's done button: the login may be finished, so the agent is checked. */
  finishSignIn: () => void;
  retrySignIn: () => void;
}

export interface SettingsSignInDeps {
  cwd: string | undefined;
  agents: readonly AgentProfile[];
  agentOptions: Readonly<Record<string, AgentOptions>> | undefined;
  /** Remembers what a probe learned about an agent's options. */
  rememberProbed: (profileId: string, probed: ProbedOptions) => void;
  status: AgentSignInStatus;
  signIn: ReturnType<typeof useAgentSignIn>;
}

interface SignInProbeAnswer {
  reportsStatus?: unknown;
  signInChecked?: unknown;
  authMethods?: unknown;
  canLogout?: unknown;
}

/**
 * Settings → Agents' side of signing in: the same store as the sidebar chip (`status`) and the same
 * login as the draft's panel (`signIn`), so the two cannot disagree. A check the user asks for goes
 * through `acp_probe_agent` (it may open a session in an agent that cannot report who is signed in);
 * the check that runs on its own when Settings opens goes through `acp_probe_sign_in`, which never does.
 */
export function useSettingsSignIn(deps: SettingsSignInDeps): SettingsSignIn {
  const { cwd, signIn, status } = deps;
  const [checks, setChecks] = useState<Readonly<Record<string, AgentCheck>>>({});
  const [reports, setReports] = useState<Readonly<Record<string, boolean>>>({});
  const [logoutFolders, setLogoutFolders] = useState<Readonly<Record<string, string | undefined>>>({});
  const [methods, setMethods] = useState<Readonly<Record<string, readonly AuthMethod[]>>>({});
  const [again, setAgain] = useState<Readonly<Record<string, AgainPhase>>>({});
  const againRef = useRef<Readonly<Record<string, AgainPhase>>>({});
  // Agents whose sign-in began from the Sign in again list: only their end closes it, never an older one left in the slot.
  const startedFromListRef = useRef(new Set<string>());
  const depsRef = useLatest(deps);
  const inFlightRef = useRef(new Set<string>());
  const lastSweepRef = useRef(new Map<string, number>());
  const sweepingRef = useRef(false);
  // Agents that said they cannot report who is signed in: asking again would only start them for nothing.
  const cannotReportRef = useRef(new Set<string>());
  // Agents a sweep was asked for while another ran: the running one asks them when it ends.
  const queuedRef = useRef<readonly string[] | null>(null);
  const sweepRef = useRef<(profileIds: readonly string[]) => void>(() => {});

  const setCheck = useCallback(
    (profileId: string, next: AgentCheck) => setChecks((prev) => ({ ...prev, [profileId]: next })),
    [],
  );
  const setAgainPhase = useCallback((profileId: string, phase: AgainPhase) => {
    const { [profileId]: _gone, ...rest } = againRef.current;
    againRef.current = phase === 'closed' ? rest : { ...rest, [profileId]: phase };
    setAgain(againRef.current);
    if (phase === 'closed') startedFromListRef.current.delete(profileId);
  }, []);
  const reportsRef = useRef<Readonly<Record<string, boolean>>>({});
  const learnReports = useCallback(
    (profileId: string, reportsStatus: boolean) => {
      reportsRef.current = { ...reportsRef.current, [profileId]: reportsStatus };
      setReports((prev) => (prev[profileId] === reportsStatus ? prev : { ...prev, [profileId]: reportsStatus }));
    },
    [],
  );
  const learnMethods = useCallback(
    (profileId: string, offered: readonly AuthMethod[]) => setMethods((prev) => ({ ...prev, [profileId]: offered })),
    [],
  );

  const learnLogout = useCallback((profileId: string, folder: string, supported: boolean) => {
    const next = supported ? folder : undefined;
    setLogoutFolders((prev) => prev[profileId] === next ? prev : { ...prev, [profileId]: next });
  }, []);
  // A successful v2 login is itself proof that the agent advertises authentication.
  const signedIn = signIn.agentLogin?.signedIn;
  useEffect(() => {
    if (signedIn) learnLogout(signedIn.profileId, signedIn.cwd, true);
  }, [signedIn, learnLogout]);

  // A successful v2 login can resend a held message and close its panel
  // before an older probe returns. Keep that login authoritative.
  const watchLogin = useCallback((profileId: string) => {
    const before = depsRef.current.signIn.agentLogin?.signedIn;
    return () => {
      const current = depsRef.current.signIn.agentLogin?.signedIn;
      return current?.profileId === profileId && current !== before;
    };
  }, [depsRef]);

  const check = useCallback(
    (profileId: string) => {
      const { cwd: folder, agents, agentOptions, rememberProbed, status: store } = depsRef.current;
      const name = agents.find((a) => a.id === profileId)?.name ?? profileId;
      if (inFlightRef.current.has(profileId)) return;
      if (!folder) {
        setCheck(profileId, { phase: 'done', message: `Open a folder first, then check ${name}.`, isFailure: true });
        return;
      }
      inFlightRef.current.add(profileId);
      setCheck(profileId, { phase: 'checking' });
      // The result of an earlier sign-in (done or failed) gives way to this check's own. A request that
      // still waits (idle) stays, with the refused message it will send again once signed in.
      const earlier = depsRef.current.signIn.auth.authRequest;
      const hasNewLogin = watchLogin(profileId);
      const isFinished = earlier?.status === 'signed-in' || earlier?.status === 'failed';
      if (earlier?.profileId === profileId && earlier.cwd === folder && isFinished && earlier.pending === undefined) {
        depsRef.current.signIn.auth.dismiss();
      }
      // The login shell's environment is read afresh first: a key exported after Zorvo started is only seen then.
      refreshLoginEnv()
        .then(() => invoke('acp_probe_agent', { profileId, cwd: folder, needsOptions: !hasReportedOptions(agentOptions?.[profileId]) }))
        .then((raw) => {
          if (hasNewLogin()) return setCheck(profileId, IDLE);
          const answer = parseProbeAnswer(raw);
          learnLogout(profileId, folder, (raw as SignInProbeAnswer | null)?.canLogout === true);
          if (answer) rememberProbed(profileId, answer.options);
          if (answer?.facts.signInChecked) {
            store.markSignedIn(profileId);
            // Only an agent that reports its sign-in has shown who is signed in; the others just opened a session.
            const reported = reportsRef.current[profileId];
            const message =
              reported === true
                ? `You are signed in to ${name}.`
                : reported === false
                  ? `${name} opened a session, so it looks ready. It cannot confirm who is signed in.`
                  : `${name} looks ready.`;
            setCheck(profileId, { phase: 'done', message });
          } else if (answer && answer.facts.missingEnv.length > 0) {
            // It opened a session, which proves nothing for an agent that refuses only the prompt: no Ready.
            store.markUnconfirmed(profileId);
            setCheck(profileId, { phase: 'done', message: unconfirmedMessage(name, answer.facts.missingEnv) });
          } else {
            setCheck(profileId, { phase: 'done', message: `${name} did not say whether you are signed in.` });
          }
        })
        .catch((error: unknown) => {
          if (hasNewLogin()) return setCheck(profileId, IDLE);
          const offered = parseAuthRequired(error);
          if (offered) {
            learnMethods(profileId, offered);
            store.markNeeded(profileId);
            setCheck(profileId, { phase: 'done', message: `${name} needs you to sign in.` });
            return;
          }
          // The agent's own words (stderr, a path) stay out of the UI: they say little to the user.
          setCheck(profileId, {
            phase: 'done',
            message: `Could not check ${name}. Make sure it is installed and starts, then try again.`,
            isFailure: true,
          });
        })
        .finally(() => inFlightRef.current.delete(profileId));
    },
    [depsRef, setCheck, learnMethods, learnLogout, watchLogin],
  );

  /** The agent's sign-in is running now (from a row or the draft). */
  const isSigningIn = useCallback(
    (profileId: string) => {
      const request = depsRef.current.signIn.auth.authRequest;
      return request?.profileId === profileId && (request.status === 'signing-in' || request.status === 'checking');
    },
    [depsRef],
  );
  /** A sign-in of the agent is running or just ended, so an answer asked before it is out of date. */
  const hasNewerSignIn = useCallback(
    (profileId: string) => {
      const request = depsRef.current.signIn.auth.authRequest;
      return isSigningIn(profileId) || (request?.profileId === profileId && request.cwd === depsRef.current.cwd && request.status === 'signed-in');
    },
    [depsRef, isSigningIn],
  );

  const askWithoutSession = useCallback(
    async (profileId: string, folder: string) => {
      const { status: store } = depsRef.current;
      // The user's own check of this agent got here first: it owns the agent until it ends. So does a sign-in under way.
      if (inFlightRef.current.has(profileId) || isSigningIn(profileId)) return;
      const hasNewLogin = watchLogin(profileId);
      inFlightRef.current.add(profileId);
      setCheck(profileId, { phase: 'checking' });
      try {
        const raw = (await invoke('acp_probe_sign_in', { profileId, cwd: folder })) as SignInProbeAnswer | null;
        if (hasNewLogin()) return;
        learnReports(profileId, raw?.reportsStatus === true);
        if (!hasNewerSignIn(profileId)) {
          learnLogout(profileId, folder, raw?.canLogout === true);
          if (raw?.canLogout === true) learnMethods(profileId, toAuthMethods(raw.authMethods));
        }
        if (raw?.reportsStatus !== true) cannotReportRef.current.add(profileId);
        // A sign-in that began or ended while the agent was asked knows better than this answer.
        if (raw?.signInChecked === true && !hasNewerSignIn(profileId)) store.markSignedIn(profileId);
      } catch (error) {
        if (hasNewLogin()) return;
        const offered = parseAuthRequired(error);
        if (offered) {
          learnReports(profileId, true);
          learnMethods(profileId, offered);
          if (!hasNewerSignIn(profileId)) store.markNeeded(profileId);
        }
        // Any other failure is left for the user's own Check sign-in, which explains it.
      } finally {
        inFlightRef.current.delete(profileId);
        setCheck(profileId, IDLE);
      }
    },
    [depsRef, setCheck, learnReports, learnMethods, learnLogout, isSigningIn, hasNewerSignIn, watchLogin],
  );

  const authRequest = signIn.auth.authRequest;
  const requestOf = useCallback(
    (profileId: string) => authRequest?.profileId === profileId && authRequest.cwd === cwd ? authRequest : null,
    [authRequest, cwd],
  );
  const methodsOf = useCallback(
    (profileId: string): readonly AuthMethod[] => requestOf(profileId)?.methods ?? methods[profileId] ?? [],
    [requestOf, methods],
  );
  const methodsRef = useLatest(methodsOf);

  const closeAgain = useCallback((profileId: string) => setAgainPhase(profileId, 'closed'), [setAgainPhase]);

  /**
   * Sign in again: shows the methods the agent offers under a row that reads Ready. Methods already known
   * are used as they are; otherwise the agent is asked through `acp_probe_sign_in`, which opens no session.
   */
  const openAgain = useCallback(
    (profileId: string) => {
      const { cwd: folder, agents, status: store } = depsRef.current;
      const name = agents.find((a) => a.id === profileId)?.name ?? profileId;
      const request = depsRef.current.signIn.auth.authRequest;
      // Another agent's sign-in, or this one's own check, is not cut off.
      const isRunning = request !== null && (request.status === 'signing-in' || request.status === 'checking');
      if (isRunning || inFlightRef.current.has(profileId) || againRef.current[profileId] !== undefined) return;
      // Every sign-in runs in a folder: without one the list's buttons could do nothing.
      if (!folder) {
        setCheck(profileId, { phase: 'done', message: `Open a folder first, then check ${name}.`, isFailure: true });
        return;
      }
      if (methodsRef.current(profileId).length > 0) {
        setAgainPhase(profileId, 'open');
        return;
      }
      inFlightRef.current.add(profileId);
      setAgainPhase(profileId, 'reading');
      const hasNewLogin = watchLogin(profileId);
      // A hide while the agent is asked leaves the list closed when the answer comes.
      const isStillWanted = () => againRef.current[profileId] === 'reading';
      void (async () => {
        try {
          const raw = (await invoke('acp_probe_sign_in', { profileId, cwd: folder })) as SignInProbeAnswer | null;
          if (hasNewLogin()) return setAgainPhase(profileId, 'closed');
          learnReports(profileId, raw?.reportsStatus === true);
          learnLogout(profileId, folder, raw?.canLogout === true);
          if (raw?.reportsStatus !== true) cannotReportRef.current.add(profileId);
          learnMethods(profileId, toAuthMethods(raw?.authMethods));
          if (isStillWanted()) setAgainPhase(profileId, 'open');
        } catch (error) {
          if (hasNewLogin()) return setAgainPhase(profileId, 'closed');
          const offered = parseAuthRequired(error);
          if (offered) {
            // Signed out after all: the row's own list takes over.
            learnReports(profileId, true);
            learnMethods(profileId, offered);
            if (!hasNewerSignIn(profileId)) store.markNeeded(profileId);
            setAgainPhase(profileId, 'closed');
          } else if (isStillWanted()) {
            setAgainPhase(profileId, 'closed');
            setCheck(profileId, {
              phase: 'done',
              message: `Could not check ${name}. Make sure it is installed and starts, then try again.`,
              isFailure: true,
            });
          }
        } finally {
          inFlightRef.current.delete(profileId);
        }
      })();
    },
    [depsRef, methodsRef, inFlightRef, setAgainPhase, setCheck, learnReports, learnMethods, learnLogout, watchLogin, hasNewerSignIn],
  );

  const sweep = useCallback(
    (profileIds: readonly string[]) => {
      const { cwd: folder, agentOptions } = depsRef.current;
      if (!folder) return;
      if (sweepingRef.current) {
        queuedRef.current = profileIds;
        return;
      }
      const now = Date.now();
      // Only agents whose options are known: asking never opens a session, but it does start the agent.
      const due = profileIds.filter((id) => {
        const last = lastSweepRef.current.get(id);
        const isDue = last === undefined || now - last >= SWEEP_INTERVAL_MS;
        return hasReportedOptions(agentOptions?.[id]) && !cannotReportRef.current.has(id) && isDue;
      });
      if (due.length === 0) return;
      sweepingRef.current = true;
      void (async () => {
        try {
          // One agent at a time, so opening Settings does not start them all at once.
          for (const id of due) {
            lastSweepRef.current.set(id, Date.now());
            await askWithoutSession(id, folder);
          }
        } finally {
          sweepingRef.current = false;
          const queued = queuedRef.current;
          queuedRef.current = null;
          if (queued) sweepRef.current(queued);
        }
      })();
    },
    [depsRef, askWithoutSession],
  );
  useEffect(() => {
    sweepRef.current = sweep;
  }, [sweep]);

  const signInWith = useCallback(
    (profileId: string, methodId: string) => {
      const { cwd: folder, signIn: login } = depsRef.current;
      const offered = methodsOf(profileId);
      if (!folder || offered.length === 0 || inFlightRef.current.has(profileId)) return;
      if (login.startSignIn({ profileId, cwd: folder, methods: [...offered] }, methodId)) {
        if (againRef.current[profileId] === 'open') startedFromListRef.current.add(profileId);
      }
    },
    [depsRef, methodsOf],
  );

  const { stateOf } = status;
  const signOutFor = useCallback((profileId: string) => {
    if (!cwd || logoutFolders[profileId] !== cwd || stateOf(profileId) !== 'ready') return undefined;
    return () => {
      const { signIn: login, agents, cwd: folder, status: store } = depsRef.current;
      const request = login.auth.authRequest;
      if (folder !== cwd || inFlightRef.current.has(profileId) || store.stateOf(profileId) !== 'ready') return;
      if (request?.status === 'signing-in' || request?.status === 'checking') return;
      const hasNewLogin = watchLogin(profileId);
      const name = agents.find((a) => a.id === profileId)?.name ?? profileId;
      inFlightRef.current.add(profileId);
      setCheck(profileId, { phase: 'signing-out' });
      void invoke<{ authMethods?: unknown } | null>('acp_logout', { profileId, cwd }).then(
        (answer) => {
          const current = depsRef.current.signIn;
          if (hasNewLogin()) return setCheck(profileId, IDLE);
          if (answer?.authMethods) learnMethods(profileId, toAuthMethods(answer.authMethods));
          if (request?.profileId === profileId && request.cwd === cwd && request.status === 'signed-in' && current.auth.authRequest === request) {
            current.auth.dismiss();
          }
          if (current.agentLogin?.signedIn?.cwd === cwd) current.agentLogin.forgetSignIn(profileId);
          learnLogout(profileId, cwd, false);
          store.markNeeded(profileId);
          setCheck(profileId, { phase: 'done', message: `Signed out of ${name}.` });
        },
        () => setCheck(profileId, hasNewLogin() ? IDLE : {
          phase: 'sign-out-failed', message: `Could not sign out of ${name}. Try again.`, isFailure: true,
        }),
      ).finally(() => inFlightRef.current.delete(profileId));
    };
  }, [cwd, logoutFolders, stateOf, depsRef, setCheck, learnMethods, learnLogout, watchLogin]);

  // A sign-in that began from the Sign in again list and ended with the agent Ready ends the list too.
  useEffect(() => {
    if (authRequest?.status !== 'signed-in') return;
    const id = authRequest.profileId;
    if (startedFromListRef.current.has(id) && stateOf(id) === 'ready') closeAgain(id);
  }, [authRequest, stateOf, closeAgain]);

  // Once the agent asks for a sign-in the row's own list takes over, so the Sign in again list is put away:
  // left open, it would come back by itself when the agent is Ready again.
  useEffect(() => {
    for (const [id, phase] of Object.entries(again)) {
      if (phase === 'open' && stateOf(id) === 'needed') closeAgain(id);
    }
  }, [again, stateOf, closeAgain]);

  /** The login dialog's Cancel. A request left idle by a cancel would make a new session of that agent wait on its panel. */
  const { cancel, auth } = signIn;
  /** The agent of the request in the slot when a row or the Agents menu started it; the draft's own is not this hook's. */
  const startedOutside = useCallback((): string | null => {
    const request = depsRef.current.signIn.auth.authRequest;
    return request?.isOutside ? request.profileId : null;
  }, [depsRef]);

  const cancelSignIn = useCallback(() => {
    const startedHere = startedOutside();
    const login = depsRef.current.signIn;
    // A check under way finishes on its own: only the dialog goes.
    if (login.terminal.dialog?.phase === 'checking') {
      login.terminal.close();
      return;
    }
    cancel();
    // The draft's login, and one carrying a refused message, keep their request: the panel shows it again.
    if (startedHere === null || login.auth.authRequest?.pending) return;
    auth.dismiss();
  }, [cancel, auth, depsRef, startedOutside]);

  /** The login dialog's done button: as Cancel, then the agent is asked whether the login took. */
  const finishSignIn = useCallback(() => {
    const startedHere = startedOutside();
    const login = depsRef.current.signIn;
    const phase = login.terminal.dialog?.phase;
    // A check under way finishes on its own: only the dialog goes.
    if (phase === 'checking') {
      login.terminal.close();
      return;
    }
    // A login that still runs may be done: the done button asks Zorvo to check.
    const wasRunning = phase === 'running';
    if (startedHere === null) {
      // The draft's login, drawn here while Settings is open: its own done button checks the draft's request.
      if (wasRunning) login.closeDialog();
      else cancel();
      return;
    }
    // A refused message waits on this request: the draft's own check sends it once signed in.
    if (login.auth.authRequest?.pending) {
      if (wasRunning) login.closeDialog();
      else cancel();
      return;
    }
    cancel();
    auth.dismiss();
    if (wasRunning) check(startedHere);
  }, [cancel, auth, depsRef, check, startedOutside]);

  const busyId = authRequest && (authRequest.status === 'signing-in' || authRequest.status === 'checking') ? authRequest.profileId : null;
  const { agents } = deps;
  return useMemo<SettingsSignIn>(
    () => ({
      cwd,
      stateOf: status.stateOf,
      checkOf: (profileId) => checks[profileId] ?? IDLE,
      reportsStatusOf: (profileId) => reports[profileId],
      methodsOf,
      againOf: (profileId) => again[profileId] ?? 'closed',
      openAgain,
      closeAgain,
      requestOf,
      check,
      signInWith,
      signOutFor,
      sweep,
      busyAgentId: busyId,
      busyAgentName: busyId === null ? null : (agents.find((a) => a.id === busyId)?.name ?? busyId),
      terminal: signIn.terminal,
      cancelSignIn,
      finishSignIn,
      retrySignIn: signIn.retryStart,
    }),
    [cwd, status.stateOf, checks, reports, methodsOf, again, openAgain, closeAgain, requestOf, busyId, agents, check, signInWith, signOutFor, sweep, signIn.terminal, cancelSignIn, finishSignIn, signIn.retryStart],
  );
}
