import type { ChatMessage } from '../types';
import { patchMeta } from './acp-meta';

// A prompt response gives the local-to-remote ID mapping. Echoes can arrive first,
// including text Zorvo prefixed for the agent alone. Keep only their metadata,
// keyed by remote ID. Symbol keys stay out of serialized transcripts and IPC.
const earlyMeta = Symbol('unconfirmed ACP user message metadata');
type Metadata = Record<string, unknown>;
type Prompt = ChatMessage & { [earlyMeta]?: ReadonlyMap<string, Metadata> };

function pending(message: ChatMessage): boolean {
  return message.role === 'user' && message.acpPending === true && message.acpMessageId === undefined;
}

/** Share one immutable snapshot among the submissions that could own this echo. */
export function deferPromptEcho(messages: Prompt[], messageId: string, patch: unknown): ChatMessage[] {
  if (patch === undefined) return messages;
  const submissions = messages.filter(pending);
  const previous = submissions.find((m) => m[earlyMeta])?.[earlyMeta];
  const before = previous?.get(messageId);
  const after = patchMeta(before, patch);
  // One response per submission. An agent cannot grow this map by inventing extra IDs.
  if (before === after || (!before && (previous?.size ?? 0) >= submissions.length)) return messages;
  const next = new Map(previous);
  if (after) next.set(messageId, after);
  else next.delete(messageId);
  return messages.map((m) => (pending(m) ? { ...m, [earlyMeta]: next } : m));
}

function withoutPending(message: Prompt): ChatMessage {
  const { acpPending: _pending, [earlyMeta]: _meta, ...rest } = message;
  return rest;
}

/** Reject one prompt or abandon every outstanding request when a connection ends. */
export function clearPendingPrompts(messages: Prompt[], localMessageId?: string): ChatMessage[] {
  const affected = (m: ChatMessage) => pending(m) && (localMessageId === undefined || m.id === localMessageId);
  return messages.some(affected) ? messages.map((m) => (affected(m) ? withoutPending(m) : m)) : messages;
}

/** Only a response for this exact submission can bind a remote user message ID. */
export function acceptPromptMessage(messages: Prompt[], messageId: string, localMessageId?: string): ChatMessage[] {
  if (!localMessageId || !messageId) return messages;
  const submission = messages.find((m) => m.id === localMessageId && pending(m));
  if (!submission || messages.some((m) => m.role === 'user' && m.acpMessageId === messageId)) return messages;
  const previous = submission[earlyMeta];
  const meta = previous?.get(messageId);
  const remaining = new Map(previous);
  remaining.delete(messageId);
  return messages.map((m) => {
    if (m === submission) {
      return { ...withoutPending(m), acpMessageId: messageId, ...(meta ? { acpMeta: meta } : {}) };
    }
    return meta && pending(m) ? { ...m, [earlyMeta]: remaining } : m;
  });
}
