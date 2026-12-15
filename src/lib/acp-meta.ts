/**
 * ACP v2 metadata patches: an omitted `_meta` leaves the stored map unchanged,
 * `null` clears it, and an object patches it one top-level key at a time. A
 * key set to `null` is removed; another value replaces that key whole.
 */
type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Applies a `_meta` patch; `undefined` means no stored metadata remains. */
export function patchMeta(
  current: Record<string, unknown> | undefined,
  patch: unknown,
): Record<string, unknown> | undefined {
  if (patch === undefined) return current;
  if (patch === null) return undefined;
  if (!isObject(patch)) return current;
  const next: Record<string, unknown> = { ...(current ?? {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

/** Keeps only a plain object as stored metadata; anything else is dropped. */
export function validMeta(value: unknown): Record<string, unknown> | undefined {
  if (!isObject(value)) return undefined;
  return Object.keys(value).length > 0 ? { ...value } : undefined;
}
