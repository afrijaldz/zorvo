import { escapeVisibleLines } from './visible-text';

/** How many terminal output bytes Zorvo keeps per terminal, newest kept. */
export const MAX_TERMINAL_BYTES = 64 * 1024;

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Decodes strict RFC 4648 base64 to bytes, or null when the text is not base64. */
export function decodeBase64(data: string): Uint8Array | null {
  if (data.length % 4 !== 0 || !BASE64.test(data)) return null;
  try {
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

/** Base64 of bytes, with standard padding. */
export function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index++) binary += String.fromCharCode(bytes[index]);
  return btoa(binary);
}

/**
 * Validates base64 and decodes only the newest bytes up to `maxBytes`, so a
 * huge agent string cannot force a huge allocation before it is bounded.
 */
export function decodeTerminalTail(
  data: string,
  maxBytes = MAX_TERMINAL_BYTES,
): { bytes: Uint8Array; truncated: boolean } | null {
  if (data.length % 4 !== 0 || !BASE64.test(data)) return null;
  const maxChars = Math.ceil(maxBytes / 3) * 4;
  const cut = data.length > maxChars;
  const slice = cut ? data.slice(data.length - maxChars) : data;
  const bytes = decodeBase64(slice);
  if (!bytes) return null;
  if (bytes.length <= maxBytes && !cut) return { bytes, truncated: false };
  return { bytes: bytes.length > maxBytes ? bytes.slice(bytes.length - maxBytes) : bytes, truncated: true };
}

/** Appends a base64 chunk to the retained bytes, keeping the newest `MAX_TERMINAL_BYTES`. */
export function appendTerminalData(
  previous: string | undefined,
  data: string,
): { output: string; truncated: boolean } | null {
  const decoded = decodeTerminalTail(data);
  if (!decoded) return null;
  const next = decoded.bytes;
  const base = previous ? decodeBase64(previous) : new Uint8Array(0);
  if (!base) return { output: encodeBase64(next), truncated: decoded.truncated };
  const combined = new Uint8Array(base.length + next.length);
  combined.set(base, 0);
  combined.set(next, base.length);
  if (combined.length <= MAX_TERMINAL_BYTES && !decoded.truncated) {
    return { output: encodeBase64(combined), truncated: false };
  }
  return { output: encodeBase64(combined.slice(combined.length - MAX_TERMINAL_BYTES)), truncated: true };
}

/** An authoritative output snapshot, bounded to the newest bytes. */
export function terminalSnapshot(data: string): { output: string; truncated: boolean } | null {
  const decoded = decodeTerminalTail(data);
  if (!decoded) return null;
  return { output: encodeBase64(decoded.bytes), truncated: decoded.truncated };
}

/** Removes terminal escape sequences so output cannot drive the page as a terminal would. */
function stripEscapes(text: string): string {
  /* eslint-disable no-control-regex -- matching terminal escape control bytes is the point */
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\x9b[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  /* eslint-enable no-control-regex */
}

/**
 * The terminal output as a sanitized plain transcript: escape sequences stripped,
 * line breaks normalized, and control/bidi characters made visible.
 */
export function terminalOutputText(output: string | undefined): string {
  if (!output) return '';
  const bytes = decodeBase64(output);
  if (!bytes) return '';
  return escapeVisibleLines(stripEscapes(new TextDecoder('utf-8').decode(bytes)));
}
