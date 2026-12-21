import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { useLatest } from './useLatest';
import type { PermissionRequestPayload } from '../lib/acp-events';
import { toElicitationCard } from '../lib/acp-elicitation';
import { toListedSessions, type ListedSessions } from '../lib/session-list';
import { unavailableChoiceReason } from '../lib/qwen-workflow-mode';
import type { ContextUsage, ElicitationAnswer, ElicitationCard, SlashCommand } from '../types';
import { withTurnPoint, patchUsage } from '../lib/context-usage';
import { patchMeta } from '../lib/acp-meta';
import type { ToolsRole } from '../lib/workers';

/** The one event channel the backend emits ACP traffic on. */
export const ACP_EVENT = 'acp-event';

export interface AcpMode {
  id: string;
  name: string;
  description?: string;
}

export interface AcpModes {
  currentModeId: string;
  availableModes: AcpMode[];
}

/** One model an agent offers through the `models` field of a session (not a config option). */
export interface AcpModel {
  modelId: string;
  name: string;
  description?: string;
}

/** The models of a session whose agent reports them; a model is set with `session/set_model`. */
export interface AcpModels {
  currentModelId: string;
  availableModels: AcpModel[];
}

export interface AcpConfigOption {
  id: string;
  name: string;
  category?: string;
  /** What the option does, when the agent says so. */
  description?: string;
  /** v2 booleans carry `true`/`false` and two synthetic choices; selects carry the agent's list. */
  type?: string;
  currentValue: string;
  /** `unavailable` says why the agent cannot take that choice now (Qwen Code's Workflow mode while off in its settings). */
  options: { value: string; name: string; description?: string; unavailable?: string }[];
}

/** Live facts about one ACP session, as reported by its agent. */
export interface AcpSessionInfo {
  acpSessionId: string;
  modes: AcpModes | null;
  /** Null when the agent reports no `models` (or, when a session is reopened, did not repeat them). */
  models: AcpModels | null;
  configOptions: AcpConfigOption[];
  /** The agent's slash commands, from its latest available_commands_update. */
  commands: SlashCommand[];
  /** Context window use, from the agent's latest usage_update. */
  usage?: ContextUsage;
  /** `usage.used` at each turn end, oldest first, at most `MAX_TURN_POINTS`; memory only, for the run. */
  turnUsage?: number[];
  /** How many turns have ended in this run; it changes at every turn end, which `turnUsage` stops doing once full. */
  turnsEnded?: number;
  canFork: boolean;
  /** The agent can reopen a session of its own (session/resume or session/load). */
  canReopen: boolean;
  /** The ACP version this connection negotiated. */
  protocol?: 'v1' | 'v2';
  /** Session metadata stored from `session_info_update` in ACP v2. */
  meta?: Record<string, unknown>;
  /** Metadata stored from `usage_update` in ACP v2. */
  usageMeta?: Record<string, unknown>;
  /** How the backend reopened an earlier session; absent for a start or a fork. */
  reopenedWith?: 'resume' | 'load';
  /** How the session reaches Zorvo's tools; absent when it has none. */
  toolsPath?: 'mcp' | 'command';
  /** It has Zorvo's agent tools, not only computer use; absent when it has not. */
  agentTools?: true;
  isBusy: boolean;
}

/** What an agent reports for a session that the composer offers a choice of. */
export type AcpOptions = Pick<AcpSessionInfo, 'modes' | 'configOptions'> &
  Partial<Pick<AcpSessionInfo, 'models' | 'reopenedWith'>>;

export interface TurnResult {
  stopReason?: string;
  error?: string;
}

export interface AcpHandlers {
  onUpdate: (sessionId: string, update: unknown, protocol?: 'v1' | 'v2', childSessionId?: string) => void;
  /** The agent acknowledged insertion of a v2 prompt with its message id. */
  onPromptAccepted?: (sessionId: string, messageId: string, localMessageId?: string) => void;
  onPromptRejected?: (sessionId: string, localMessageId: string, result: TurnResult, standalone: boolean) => void;
  /** The agent cancelled one of its pending permission requests. */
  onPermissionCancelled?: (sessionId: string, requestId: string | number) => void;
  /** The agent cancelled one of its pending elicitation requests. */
  onElicitationCancelled?: (sessionId: string, key: string) => void;
  /** OpenCode's `opencode/session/child_update` notification for a background child subagent. */
  onChildUpdate?: (sessionId: string, childUpdate: unknown) => void;
  onPermission: (sessionId: string, request: PermissionRequestPayload) => void;
  /** The agent asks the user for input, or to open a page; a malformed request is never passed on. */
  onElicitation: (sessionId: string, card: ElicitationCard) => void;
  /** The agent reports a page it sent the user to as done. */
  onElicitationComplete: (sessionId: string, key: string) => void;
  onTurnEnd: (sessionId: string, result: TurnResult) => void;
  onExit: (sessionId: string, code: number | null) => void;
  /** Failures that would otherwise go unnoticed, e.g. not being able to listen for agent events. */
  onError?: (message: string) => void;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === 'string';
const hasMeta = (update: Json): boolean => Object.prototype.hasOwnProperty.call(update, '_meta');

function withMetaField<K extends 'meta' | 'usageMeta'>(info: AcpSessionInfo, field: K, meta: Record<string, unknown> | undefined): AcpSessionInfo {
  const next = { ...info };
  if (meta === undefined) delete next[field];
  else next[field] = meta;
  return next;
}

function withUsagePatch(info: AcpSessionInfo, update: Json): AcpSessionInfo {
  const usage = patchUsage(info.usage, update);
  const next = { ...info };
  if (usage === undefined) delete next.usage;
  else next.usage = usage;
  if (hasMeta(update)) return withMetaField(next, 'usageMeta', patchMeta(next.usageMeta, update._meta));
  return next;
}

/** Validates modes an agent reported; null when malformed. */
export function toModes(raw: unknown): AcpModes | null {
  if (!isObject(raw) || !isString(raw.currentModeId) || !Array.isArray(raw.availableModes)) return null;
  const availableModes = raw.availableModes
    .filter(isObject)
    .filter((m) => isString(m.id) && isString(m.name))
    .map((m) => ({ id: m.id as string, name: m.name as string, description: isString(m.description) ? m.description : undefined }));
  return { currentModeId: raw.currentModeId, availableModes };
}

/** Validates models an agent reported; null when malformed. */
export function toModels(raw: unknown): AcpModels | null {
  if (!isObject(raw) || !isString(raw.currentModelId) || !Array.isArray(raw.availableModels)) return null;
  const availableModels = raw.availableModels
    .filter(isObject)
    .filter((m) => isString(m.modelId) && isString(m.name))
    .map((m) => ({
      modelId: m.modelId as string,
      name: m.name as string,
      description: isString(m.description) ? m.description : undefined,
    }));
  return { currentModelId: raw.currentModelId, availableModels };
}

/** Validates config options an agent reported, dropping malformed ones. */
export function toConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isObject).flatMap((option): AcpConfigOption[] => {
    const id = isString(option.id)
      ? option.id
      : isString(option.configId)
        ? option.configId
        : undefined;
    if (!id || !isString(option.name)) return [];
    const common = {
      id,
      name: option.name,
      category: isString(option.category) ? option.category : undefined,
      description: isString(option.description) && option.description ? option.description : undefined,
    };
    if (option.type === 'boolean') {
      const current = typeof option.currentValue === 'boolean' ? String(option.currentValue) : option.currentValue;
      if (current !== 'true' && current !== 'false') return [];
      return [
        {
          ...common,
          type: 'boolean' as const,
          currentValue: current,
          options: [
            { value: 'true', name: 'On' },
            { value: 'false', name: 'Off' },
          ],
        },
      ];
    }
    if (!isString(option.currentValue) || !Array.isArray(option.options)) return [];
    const choices = option.options
      .filter(isObject)
      .filter((c) => isString(c.value) && isString(c.name))
      .map((c) => {
        const unavailable = unavailableChoiceReason(option, c.value as string);
        return {
          value: c.value as string,
          name: c.name as string,
          description: isString(c.description) && c.description ? c.description : undefined,
          ...(unavailable ? { unavailable } : {}),
        };
      });
    return [
      {
        ...common,
        // v1 options have no type; adding one would change the saved shape.
        ...(option.type === 'select' ? { type: 'select' as const } : {}),
        currentValue: option.currentValue,
        options: choices,
      },
    ];
  });
}

/** Validates an agent's command list, dropping malformed entries. */
export function toCommands(raw: unknown): SlashCommand[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isObject).flatMap((command) => {
    if (!isString(command.name)) return [];
    const input = isObject(command.input) ? command.input : {};
    return [
      {
        name: command.name,
        description: isString(command.description) ? command.description : '',
        ...(isString(input.hint) ? { hint: input.hint } : {}),
      },
    ];
  });
}

export function toInfo(raw: unknown): AcpSessionInfo {
  const started = isObject(raw) ? raw : {};
  const protocol = started.protocol === 'v2' ? 'v2' : 'v1';
  const capabilities = isObject(started.agentCapabilities) ? started.agentCapabilities : {};
  const sessionCaps = isObject(capabilities.sessionCapabilities) ? capabilities.sessionCapabilities : {};
  const v2Session = isObject(capabilities.session) ? capabilities.session : {};
  const reopenedWith =
    started.reopenedWith === 'resume' || started.reopenedWith === 'load' ? started.reopenedWith : undefined;
  const toolsPath = started.toolsPath === 'mcp' || started.toolsPath === 'command' ? started.toolsPath : undefined;
  return {
    acpSessionId: isString(started.acpSessionId) ? started.acpSessionId : '',
    modes: toModes(started.modes),
    models: toModels(started.models),
    configOptions: toConfigOptions(started.configOptions),
    commands: toCommands(started.commands),
    canFork: protocol === 'v2' ? isObject(v2Session.fork) : isObject(sessionCaps.fork),
    canReopen:
      protocol === 'v2'
        ? isObject(capabilities.session)
        : capabilities.loadSession === true || isObject(sessionCaps.resume),
    protocol,
    ...(reopenedWith ? { reopenedWith } : {}),
    ...(toolsPath ? { toolsPath } : {}),
    ...(toolsPath && started.agentTools === true ? { agentTools: true as const } : {}),
    isBusy: false,
  };
}

/**
 * ACP sessions in the backend: starting, prompting, permissions, modes and
 * config, plus the busy state of each turn (busy from prompt to turn end).
 */
export function useAcpSessions(handlers: AcpHandlers) {
  const [info, setInfo] = useState<Record<string, AcpSessionInfo>>({});
  // When each busy session's current turn started.
  const [busySince, setBusySince] = useState<Record<string, number>>({});
  const handlersRef = useLatest(handlers);
  const protocolRef = useRef(new Map<string, 'v1' | 'v2'>());
  // Commands and the v2 snapshot can precede the open response. Only the
  // matching open can publish them, even when another launch uses the same id.
  const opening = useRef(new Map<string, { token: symbol; snapshot: AcpSessionInfo; commands?: SlashCommand[] }>());
  const foreground = useRef(new Set<string>());
  const submissions = useRef(new Map<string, string>());

  const patch = useCallback((sessionId: string, change: (current: AcpSessionInfo) => AcpSessionInfo) => {
    const pending = opening.current.get(sessionId);
    if (pending) {
      opening.current.set(sessionId, { ...pending, snapshot: change(pending.snapshot) });
      return;
    }
    setInfo((prev) => (prev[sessionId] ? { ...prev, [sessionId]: change(prev[sessionId]) } : prev));
  }, []);

  const setBusy = useCallback(
    (sessionId: string, isBusy: boolean) => {
      patch(sessionId, (current) => ({ ...current, isBusy }));
      setBusySince((prev) => {
        if (isBusy) return sessionId in prev ? prev : { ...prev, [sessionId]: Date.now() };
        const { [sessionId]: _ended, ...rest } = prev;
        return sessionId in prev ? rest : prev;
      });
    },
    [patch],
  );

  useEffect(() => {
    let isCancelled = false;
    let unlisten: UnlistenFn | null = null;
    listen<Json>(ACP_EVENT, ({ payload }) => {
      if (!isObject(payload) || !isString(payload.sessionId)) return;
      const sessionId = payload.sessionId;
      const h = handlersRef.current;
      switch (payload.kind) {
        case 'update': {
          const update = payload.update;
          const eventProtocol = payload.protocol === 'v2' ? 'v2' : payload.protocol === 'v1' ? 'v1' : undefined;
          const childSessionId = isString(payload.childSessionId) && payload.childSessionId ? payload.childSessionId : undefined;
          if (eventProtocol) protocolRef.current.set(sessionId, eventProtocol);
          const protocol = eventProtocol ?? protocolRef.current.get(sessionId) ?? 'v1';
          // Child session updates belong to their own transcript state, never the parent session's info.
          if (!childSessionId) {
            if (protocol === 'v2' && isObject(update) && update.sessionUpdate === 'state_update' && isString(update.state)) {
              // A repeated idle can arrive between the prompt write and insertion.
              // Only a real active-to-idle transition ends work (turn-end from Rust).
              if (update.state === 'idle' || update.state === 'unknown') {
                foreground.current.delete(sessionId);
                if (update.state === 'unknown' || !submissions.current.has(sessionId)) setBusy(sessionId, false);
              } else {
                foreground.current.add(sessionId);
                setBusy(sessionId, true);
              }
            }
            if (isObject(update) && update.sessionUpdate === 'current_mode_update' && isString(update.currentModeId)) {
              const modeId = update.currentModeId;
              patch(sessionId, (c) => (c.modes ? { ...c, modes: { ...c.modes, currentModeId: modeId } } : c));
            }
            if (isObject(update) && update.sessionUpdate === 'available_commands_update') {
              const commands = toCommands(update.availableCommands);
              const pending = opening.current.get(sessionId);
              if (pending) opening.current.set(sessionId, { ...pending, commands });
              else patch(sessionId, (c) => ({ ...c, commands }));
            }
            if (isObject(update) && update.sessionUpdate === 'usage_update') {
              if (protocol === 'v2') {
                patch(sessionId, (c) => withUsagePatch(c, update));
              } else {
                const { used, size, cost } = update;
                const amount = isObject(cost) && typeof cost.amount === 'number' ? cost.amount : undefined;
                const currency = isObject(cost) && isString(cost.currency) ? cost.currency : undefined;
                if (typeof used === 'number' && typeof size === 'number') {
                  const usage = { used, size, ...(amount !== undefined && currency ? { cost: { amount, currency } } : {}) };
                  patch(sessionId, (c) => ({ ...c, usage }));
                }
              }
            }
            if (isObject(update) && update.sessionUpdate === 'session_info_update' && protocol === 'v2' && hasMeta(update)) {
              patch(sessionId, (c) => withMetaField(c, 'meta', patchMeta(c.meta, update._meta)));
            }
            if (isObject(update) && update.sessionUpdate === 'config_option_update') {
              const options = toConfigOptions(update.configOptions);
              patch(sessionId, (c) => ({ ...c, configOptions: options }));
            }
          }
          if (childSessionId) {
            if (protocol === 'v2') h.onUpdate(sessionId, update, 'v2', childSessionId);
            else if (eventProtocol) h.onUpdate(sessionId, update, eventProtocol, childSessionId);
            else h.onUpdate(sessionId, update, undefined, childSessionId);
          } else if (protocol === 'v2') h.onUpdate(sessionId, update, 'v2');
          else if (eventProtocol) h.onUpdate(sessionId, update, eventProtocol);
          else h.onUpdate(sessionId, update);
          break;
        }
        case 'child-update':
          h.onChildUpdate?.(sessionId, payload.childUpdate);
          break;
        case 'permission':
          if (!isString(payload.requestId) && !Number.isSafeInteger(payload.requestId)) break;
          h.onPermission(sessionId, {
            requestId: payload.requestId as string | number,
            toolCall: payload.toolCall,
            options: payload.options,
            ...(payload.protocol === 'v2' || protocolRef.current.get(sessionId) === 'v2' ? {
              protocol: 'v2' as const,
              title: isString(payload.title) ? payload.title : undefined,
              description: isString(payload.description) ? payload.description : undefined,
              subject: payload.subject,
              ...(isString(payload.childSessionId) ? { childSessionId: payload.childSessionId } : {}),
            } : {}),
          });
          break;
        case 'elicitation': {
          const card = toElicitationCard(sessionId, payload.key, payload.request, Date.now(),
            isString(payload.childSessionId) ? payload.childSessionId : undefined);
          if (card) h.onElicitation(sessionId, card);
          break;
        }
        case 'elicitation-complete':
          if (isString(payload.key)) h.onElicitationComplete(sessionId, payload.key);
          break;
        case 'prompt-accepted':
          if (isString(payload.messageId) && payload.messageId) {
            if (isString(payload.localMessageId)) h.onPromptAccepted?.(sessionId, payload.messageId, payload.localMessageId);
            else h.onPromptAccepted?.(sessionId, payload.messageId);
          }
          break;
        case 'prompt-rejected': {
          const { localMessageId, error, cancelled } = payload;
          if (!isString(localMessageId) || !isString(error)) break;
          const current = submissions.current.get(sessionId) === localMessageId;
          if (current) submissions.current.delete(sessionId);
          const standalone = current && !foreground.current.has(sessionId);
          if (standalone) setBusy(sessionId, false);
          h.onPromptRejected?.(sessionId, localMessageId, cancelled === true ? { stopReason: 'cancelled' } : { error }, standalone);
          break;
        }
        case 'permission-cancelled':
          if (isString(payload.requestId) || typeof payload.requestId === 'number') {
            h.onPermissionCancelled?.(sessionId, payload.requestId);
          }
          break;
        case 'elicitation-cancelled':
          if (isString(payload.key) && payload.key) h.onElicitationCancelled?.(sessionId, payload.key);
          break;
        case 'turn-end':
          foreground.current.delete(sessionId);
          submissions.current.delete(sessionId);
          setBusy(sessionId, false);
          patch(sessionId, (c) => ({
            ...c,
            turnsEnded: (c.turnsEnded ?? 0) + 1,
            ...(c.usage ? { turnUsage: withTurnPoint(c.turnUsage, c.usage.used) } : {}),
          }));
          h.onTurnEnd(
            sessionId,
            isString(payload.error)
              ? { error: payload.error }
              : { stopReason: isString(payload.stopReason) ? payload.stopReason : undefined },
          );
          break;
        case 'exit':
          foreground.current.delete(sessionId);
          submissions.current.delete(sessionId);
          setBusy(sessionId, false);
          h.onExit(sessionId, typeof payload.code === 'number' ? payload.code : null);
          break;
      }
    })
      .then((stop) => {
        if (isCancelled) stop();
        else unlisten = stop;
      })
      .catch((error) => {
        handlersRef.current.onError?.(`Cannot receive agent events: ${String(error)}`);
      });
    return () => {
      isCancelled = true;
      unlisten?.();
    };
  }, [handlersRef, patch, setBusy]);

  const open = useCallback(async (sessionId: string, request: () => Promise<unknown>) => {
    const token = Symbol();
    opening.current.set(sessionId, { token, snapshot: toInfo({}) });
    foreground.current.delete(sessionId);
    submissions.current.delete(sessionId);
    protocolRef.current.delete(sessionId);
    setBusy(sessionId, false);
    let info: AcpSessionInfo;
    try {
      info = toInfo(await request());
    } catch (error) {
      if (opening.current.get(sessionId)?.token === token) {
        opening.current.delete(sessionId);
        foreground.current.delete(sessionId);
        protocolRef.current.delete(sessionId);
        setBusy(sessionId, false);
      }
      throw error;
    }
    const pending = opening.current.get(sessionId);
    if (pending?.token !== token) return info;
    opening.current.delete(sessionId);
    protocolRef.current.set(sessionId, info.protocol ?? 'v1');
    const { usage, usageMeta, meta, isBusy, turnsEnded, turnUsage } = pending.snapshot;
    const started = {
      ...info,
      commands: pending.commands ?? info.commands,
      ...(info.protocol === 'v2' ? { isBusy, usage, usageMeta, meta, turnsEnded, turnUsage } : {}),
    };
    setInfo((prev) => ({ ...prev, [sessionId]: started }));
    return started;
  }, [setBusy]);

  /** A `privateModelId` makes it a Zorvo Private session; an ordinary start sends no such key at all. */
  const start = useCallback(
    async (
      sessionId: string,
      cwd: string,
      profileId: string,
      tools: ToolsRole | null,
      privateModelId?: string,
      privateOwnKey = false,
      privateSessionCap?: number,
    ) =>
      open(
        sessionId,
        () => invoke('acp_start_session', {
          sessionId,
          cwd,
          profileId,
          agentTools: tools !== null,
          workerTools: tools === 'worker',
          // An ordinary launch carries none of the private keys.
          ...(privateModelId !== undefined ? { privateModelId } : {}),
          ...(privateModelId !== undefined && privateOwnKey ? { privateOwnKey: true } : {}),
          ...(privateModelId !== undefined && privateSessionCap !== undefined ? { privateSessionCap } : {}),
        }),
      ),
    [open],
  );

  /** A private session is reopened on its model again; the backend refuses a plain reopen of one. */
  const reopen = useCallback(
    async (
      sessionId: string,
      cwd: string,
      profileId: string,
      acpSessionId: string,
      tools: ToolsRole | null,
      privateModelId?: string,
      privateOwnKey = false,
      privateSessionCap?: number,
    ) =>
      open(
        sessionId,
        () => invoke('acp_reopen_session', {
          sessionId,
          cwd,
          profileId,
          acpSessionId,
          agentTools: tools !== null,
          workerTools: tools === 'worker',
          // An ordinary launch carries none of the private keys.
          ...(privateModelId !== undefined ? { privateModelId } : {}),
          ...(privateModelId !== undefined && privateOwnKey ? { privateOwnKey: true } : {}),
          ...(privateModelId !== undefined && privateSessionCap !== undefined ? { privateSessionCap } : {}),
        }),
      ),
    [open],
  );

  const takeSessionCapReset = useCallback(
    async (sessionId: string): Promise<number | null> =>
      invoke<number | null>('private_take_session_cap_reset', { sessionId }).catch(() => null),
    [],
  );

  const importSession = useCallback(
    async (sessionId: string, cwd: string, profileId: string, acpSessionId: string, agentTools: boolean) =>
      open(sessionId, () => invoke('acp_import_session', { sessionId, cwd, profileId, acpSessionId, agentTools })),
    [open],
  );

  /** The agent's sessions in `cwd`, as the backend validated them. */
  const listSessions = useCallback(
    async (profileId: string, cwd: string): Promise<ListedSessions> =>
      toListedSessions(await invoke('acp_list_sessions', { profileId, cwd })),
    [],
  );

  const fork = useCallback(
    async (sourceSessionId: string, sessionId: string, cwd: string, agentTools: boolean) =>
      open(sessionId, () => invoke('acp_fork_session', { sourceSessionId, sessionId, cwd, agentTools })),
    [open],
  );

  const prompt = useCallback(
    async (sessionId: string, text: string, attachments: readonly string[] = [], localMessageId?: string) => {
      if (localMessageId) submissions.current.set(sessionId, localMessageId);
      setBusy(sessionId, true);
      try {
        await invoke('acp_prompt', { sessionId, text, attachments, ...(localMessageId ? { localMessageId } : {}) });
      } catch (error) {
        if (!localMessageId || submissions.current.get(sessionId) === localMessageId) {
          submissions.current.delete(sessionId);
          if (!foreground.current.has(sessionId)) setBusy(sessionId, false);
        }
        throw error;
      }
    },
    [setBusy],
  );

  /** Resolves with the keys of the elicitations the backend answered `cancel`. */
  const cancel = useCallback(
    async (sessionId: string) => (await invoke<string[] | null>('acp_cancel', { sessionId })) ?? [],
    [],
  );

  const respondPermission = useCallback(
    (sessionId: string, requestId: string | number, optionId: string | null, answers?: Record<string, string>) =>
      // `answers` are Qwen Code's `ask_user_question` answers: sent only when there are some, never kept here.
      invoke<void>('acp_respond_permission', { sessionId, requestId, optionId, ...(answers ? { answers } : {}) }),
    [],
  );

  /** Only the answer's action and content go out; nothing of it is kept here. */
  const respondElicitation = useCallback(
    (sessionId: string, key: string, answer: ElicitationAnswer) =>
      invoke<void>('acp_respond_elicitation', {
        sessionId,
        key,
        action: answer.action,
        content: answer.action === 'accept' ? (answer.content ?? null) : null,
      }),
    [],
  );

  const reopenElicitationUrl = useCallback(
    (sessionId: string, key: string) => invoke<void>('acp_reopen_elicitation_url', { sessionId, key }),
    [],
  );

  const setMode = useCallback(
    async (sessionId: string, modeId: string) => {
      await invoke('acp_set_mode', { sessionId, modeId });
      patch(sessionId, (c) => (c.modes ? { ...c, modes: { ...c.modes, currentModeId: modeId } } : c));
    },
    [patch],
  );

  /** Rejects when the agent refuses the model; the one it runs is kept. */
  const setModel = useCallback(
    async (sessionId: string, modelId: string) => {
      await invoke('acp_set_model', { sessionId, modelId });
      patch(sessionId, (c) => (c.models ? { ...c, models: { ...c.models, currentModelId: modelId } } : c));
    },
    [patch],
  );

  const setConfigOption = useCallback(
    /** Resolves with the options the agent reports after the change, which may be none. */
    async (sessionId: string, configId: string, value: string): Promise<AcpConfigOption[]> => {
      const options = toConfigOptions(await invoke('acp_set_config_option', { sessionId, configId, value }));
      patch(sessionId, (c) => ({ ...c, configOptions: options.length > 0 ? options : c.configOptions }));
      return options;
    },
    [patch],
  );

  /** Ends the agent process the session runs on; each session on it then gets `exit`. */
  const endAgent = useCallback((sessionId: string) => invoke<void>('acp_end_agent', { sessionId }), []);

  /** Cancels one ACP v2 background item (or child session) that advertises cancel. */
  const cancelWork = useCallback(
    (sessionId: string, kind: string, itemId: string, childSessionId?: string) =>
      invoke<void>('acp_cancel_work', { sessionId, kind, itemId, childSessionId: childSessionId ?? null }),
    [],
  );

  const stop = useCallback((sessionId: string) => {
    opening.current.delete(sessionId);
    foreground.current.delete(sessionId);
    submissions.current.delete(sessionId);
    setBusy(sessionId, false);
    protocolRef.current.delete(sessionId);
    setInfo((prev) => {
      const { [sessionId]: _removed, ...rest } = prev;
      return rest;
    });
    return invoke<void>('acp_stop_session', { sessionId });
  }, [setBusy]);

  const isBusy = useCallback((sessionId: string) => info[sessionId]?.isBusy ?? false, [info]);
  const busySinceOf = useCallback((sessionId: string): number | undefined => busySince[sessionId], [busySince]);
  const canFork = useCallback((sessionId: string) => info[sessionId]?.canFork ?? false, [info]);

  return {
    info,
    start,
    reopen,
    takeSessionCapReset,
    importSession,
    listSessions,
    fork,
    prompt,
    cancel,
    respondPermission,
    respondElicitation,
    reopenElicitationUrl,
    setMode,
    setModel,
    setConfigOption,
    stop,
    endAgent,
    cancelWork,
    isBusy,
    busySinceOf,
    canFork,
  };
}
