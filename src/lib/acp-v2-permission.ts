import type { ChatMessage } from '../types';
import {
  applyPermissionRequest,
  isObject,
  type AcpReducerContext,
  type Json,
  type PermissionRequestPayload,
} from './acp-events';
import { applyAcpV2Update } from './acp-v2-events';

/** Only a tool_call subject patches a tool. The bridge also synthesizes a
 * display-only toolCall for command subjects and unstructured requests. */
export function permissionToolUpdate({ subject }: PermissionRequestPayload): Json | undefined {
  if (!isObject(subject) || subject.type !== 'tool_call' || !isObject(subject.toolCall)) return undefined;
  return { ...subject.toolCall, sessionUpdate: 'tool_call_update' };
}

/** Patch the requesting session's tool before displaying the question.
 * Child updates belong to the child runtime, even if a parent tool has the same id. */
export function applyV2PermissionRequest(
  messages: ChatMessage[],
  payload: PermissionRequestPayload,
  ctx: AcpReducerContext,
): ChatMessage[] {
  const update = permissionToolUpdate(payload);
  const patched = update && !payload.childSessionId ? applyAcpV2Update(messages, update, ctx) : messages;
  return applyPermissionRequest(patched, { ...payload, protocol: 'v2' }, ctx);
}
