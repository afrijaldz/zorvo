import { type ReactNode } from "react";

/** The most nodes drawn: a big JSON stays responsive, and the rest says so. */
const MAX_NODES = 2_000;
/** A leaf string longer than this is cut; its whole value is never useful in a tree row. */
const MAX_STRING = 400;

type Budget = { left: number };

const isContainer = (value: unknown): value is object => typeof value === "object" && value !== null;

const LEAF_STYLE = (value: unknown): string => {
  if (value === null) return "text-fg-subtle";
  if (typeof value === "string") return "text-status-running";
  if (typeof value === "number") return "text-status-attention";
  if (typeof value === "boolean") return "text-status-merged";
  return "text-fg-secondary";
};

function leafText(value: unknown): string {
  if (typeof value === "string") {
    return JSON.stringify(value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value);
  }
  if (value === null) return "null";
  return String(value);
}

function entriesOf(value: object): [string, unknown][] {
  return Array.isArray(value)
    ? value.map((item, index) => [String(index), item])
    : Object.entries(value as Record<string, unknown>);
}

/** One value: a key and a leaf, or a folded object/array with its children under it. */
function ValueNode({
  name,
  value,
  depth,
  budget,
}: {
  name?: string;
  value: unknown;
  depth: number;
  budget: Budget;
}): ReactNode {
  if (budget.left <= 0) return null;
  budget.left -= 1;

  const prefix = name === undefined ? null : (
    <span className="shrink-0 text-fg-subtle">
      {name}
      {": "}
    </span>
  );

  if (!isContainer(value)) {
    return (
      <div className="flex min-w-0 gap-1 py-0.5">
        {prefix}
        <span className={`min-w-0 break-words whitespace-pre-wrap ${LEAF_STYLE(value)}`}>{leafText(value)}</span>
      </div>
    );
  }

  const entries = entriesOf(value);
  let stopped = false;
  const children = entries.map(([childName, child], index) => {
    if (budget.left <= 0) {
      stopped = true;
      return null;
    }
    return <ValueNode key={`${childName}:${index}`} name={childName} value={child} depth={depth + 1} budget={budget} />;
  });

  return (
    <details open={depth === 0} className="min-w-0">
      <summary className="focus-ring cursor-pointer rounded py-0.5 select-text">
        {prefix}
        <span className="text-fg-muted">{Array.isArray(value) ? `[${entries.length}]` : `{${entries.length}}`}</span>
      </summary>
      <div className="ml-3 border-l border-border pl-3">
        {children}
        {stopped && <p className="py-0.5 text-fg-subtle">… more entries are not shown.</p>}
      </div>
    </details>
  );
}

/** A parsed JSON or YAML value as a foldable tree: the first level open, the rest a click away. */
export function JsonTree({ value }: { value: unknown }) {
  return (
    <div className="px-4 py-3 font-mono text-ui-sm text-fg-secondary select-text">
      <ValueNode value={value} depth={0} budget={{ left: MAX_NODES }} />
    </div>
  );
}
