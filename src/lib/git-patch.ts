import type { DiffRow } from '../types';

/** One `diff --git` section of a `git_patch`, with the lines it shows. */
export interface PatchSection {
  path?: string;
  oldPath?: string;
  isNew: boolean;
  rows: DiffRow[];
}

const GIT_ESCAPES: Readonly<Record<string, number>> = {
  a: 0x07,
  b: 0x08,
  t: 0x09,
  n: 0x0a,
  v: 0x0b,
  f: 0x0c,
  r: 0x0d,
  '"': 0x22,
  '\\': 0x5c,
};

/** A git C-style quoted path, or the path as written, with one trailing tab removed. */
function headerPath(raw: string): string | undefined {
  const value = raw.replace(/\r$/, '');
  if (value === '') return undefined;
  if (!value.startsWith('"')) {
    // Git ends a ---/+++ name that contains a space with a tab for GNU patch.
    const path = value.endsWith('\t') ? value.slice(0, -1) : value;
    return path === '' ? undefined : path;
  }
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  let index = 1;
  let closed = false;
  while (index < value.length) {
    const char = value[index];
    if (char === '"') {
      closed = true;
      index++;
      break;
    }
    if (char !== '\\') {
      bytes.push(...encoder.encode(char));
      index++;
      continue;
    }
    index++;
    if (index >= value.length) return undefined;
    const next = value[index];
    if (Object.prototype.hasOwnProperty.call(GIT_ESCAPES, next)) {
      bytes.push(GIT_ESCAPES[next]);
      index++;
    } else if (/[0-7]/.test(next)) {
      let octal = next;
      index++;
      while (octal.length < 3 && index < value.length && /[0-7]/.test(value[index])) {
        octal += value[index];
        index++;
      }
      bytes.push(parseInt(octal, 8) & 0xff);
    } else {
      bytes.push(...encoder.encode(next));
      index++;
    }
  }
  // A quoted path with a space may also end in the tab suffix; anything else after the quote is malformed.
  if (!closed || (index < value.length && value.slice(index) !== '\t')) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return undefined;
  }
}

interface OpenSection {
  oldHeader?: string;
  newHeader?: string;
  renameFrom?: string;
  renameTo?: string;
  copyFrom?: string;
  copyTo?: string;
  rows: DiffRow[];
  inHunk: boolean;
  oldRemaining: number;
  newRemaining: number;
  lastOldEnd?: number;
}

function openSection(): OpenSection {
  return { rows: [], inHunk: false, oldRemaining: 0, newRemaining: 0 };
}

function resolveSection(section: OpenSection): PatchSection | undefined {
  const oldHeader = section.oldHeader === '/dev/null' ? undefined : section.oldHeader;
  const newHeader = section.newHeader === '/dev/null' ? undefined : section.newHeader;
  const renameFrom = section.renameFrom ?? section.copyFrom;
  const renameTo = section.renameTo ?? section.copyTo;
  const path = newHeader ?? oldHeader ?? renameTo ?? renameFrom;
  if (!path) return undefined;
  const oldPath = renameFrom && renameFrom !== path ? renameFrom : undefined;
  return {
    path,
    ...(oldPath ? { oldPath } : {}),
    isNew: section.oldHeader === '/dev/null',
    rows: section.rows,
  };
}

/** Reads the line rows of a `git_patch` (`format: "git_patch"`), grouped by section path. */
export function parseGitPatch(text: string): PatchSection[] {
  const sections: PatchSection[] = [];
  let current: OpenSection | undefined;
  const flush = () => {
    if (!current) return;
    const resolved = resolveSection(current);
    if (resolved) sections.push(resolved);
    current = undefined;
  };

  for (const rawLine of text.split('\n')) {
    const line = rawLine;
    if (current?.inHunk && (current.oldRemaining > 0 || current.newRemaining > 0)) {
      if (line.startsWith('\\')) continue;
      if (line.startsWith('diff --git ')) {
        current.inHunk = false;
      } else if (line.startsWith('+')) {
        if (current.newRemaining > 0) {
          current.rows.push({ kind: 'added', text: line.slice(1) });
          current.newRemaining--;
        }
        if (current.oldRemaining <= 0 && current.newRemaining <= 0) current.inHunk = false;
        continue;
      } else if (line.startsWith('-')) {
        if (current.oldRemaining > 0) {
          current.rows.push({ kind: 'removed', text: line.slice(1) });
          current.oldRemaining--;
        }
        if (current.oldRemaining <= 0 && current.newRemaining <= 0) current.inHunk = false;
        continue;
      } else if (line.startsWith(' ')) {
        current.rows.push({ kind: 'context', text: line.slice(1) });
        if (current.oldRemaining > 0) current.oldRemaining--;
        if (current.newRemaining > 0) current.newRemaining--;
        if (current.oldRemaining <= 0 && current.newRemaining <= 0) current.inHunk = false;
        continue;
      } else if (line === '') {
        current.rows.push({ kind: 'context', text: '' });
        if (current.oldRemaining > 0) current.oldRemaining--;
        if (current.newRemaining > 0) current.newRemaining--;
        if (current.oldRemaining <= 0 && current.newRemaining <= 0) current.inHunk = false;
        continue;
      }
      // A malformed hunk ended early; read the rest as headers.
      current.inHunk = false;
    }

    if (line.startsWith('diff --git ')) {
      flush();
      current = openSection();
    } else if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('rename from ') || line.startsWith('rename to ') || line.startsWith('copy from ') || line.startsWith('copy to ') || line.startsWith('@@ ')) {
      if (!current) current = openSection();
      if (line.startsWith('--- ')) {
        current.oldHeader = headerPath(line.slice(4));
      } else if (line.startsWith('+++ ')) {
        current.newHeader = headerPath(line.slice(4));
      } else if (line.startsWith('rename from ')) {
        current.renameFrom = headerPath(line.slice(12));
      } else if (line.startsWith('rename to ')) {
        current.renameTo = headerPath(line.slice(10));
      } else if (line.startsWith('copy from ')) {
        current.copyFrom = headerPath(line.slice(10));
      } else if (line.startsWith('copy to ')) {
        current.copyTo = headerPath(line.slice(8));
      } else if (line.startsWith('@@ ')) {
        const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (!match) continue;
        const oldStart = Number(match[1]);
        const oldCount = match[2] === undefined ? 1 : Number(match[2]);
        const newCount = match[4] === undefined ? 1 : Number(match[4]);
        if (current.rows.length > 0 && current.lastOldEnd !== undefined && oldStart > current.lastOldEnd) {
          const gap = oldStart - current.lastOldEnd;
          current.rows.push({ kind: 'skipped', text: `${gap} unchanged line${gap === 1 ? '' : 's'}` });
        }
        current.lastOldEnd = oldStart + oldCount;
        current.inHunk = oldCount > 0 || newCount > 0;
        current.oldRemaining = oldCount;
        current.newRemaining = newCount;
      }
    }
  }
  flush();
  return sections;
}
