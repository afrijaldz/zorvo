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

/** Appends a base64 chunk to the retained bytes, keeping the newest `MAX_TERMINAL_BYTES`. */
export function appendTerminalData(
  previous: string | undefined,
  data: string,
): { output: string; truncated: boolean } | null {
  const next = decodeBase64(data);
  if (!next) return null;
  const base = previous ? decodeBase64(previous) : new Uint8Array(0);
  if (!base) return { output: encodeBase64(next), truncated: next.length > MAX_TERMINAL_BYTES };
  const combined = new Uint8Array(base.length + next.length);
  combined.set(base, 0);
  combined.set(next, base.length);
  if (combined.length <= MAX_TERMINAL_BYTES) {
    return { output: encodeBase64(combined), truncated: false };
  }
  return { output: encodeBase64(combined.slice(combined.length - MAX_TERMINAL_BYTES)), truncated: true };
}

/** An authoritative output snapshot, bounded to the newest bytes. */
export function terminalSnapshot(data: string): { output: string; truncated: boolean } | null {
  const bytes = decodeBase64(data);
  if (!bytes) return null;
  if (bytes.length <= MAX_TERMINAL_BYTES) return { output: encodeBase64(bytes), truncated: false };
  return { output: encodeBase64(bytes.slice(bytes.length - MAX_TERMINAL_BYTES)), truncated: true };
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
