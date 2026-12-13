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

function keyCount(record: object): number {
  let count = 0;
  for (const key in record) {
    if (Object.prototype.hasOwnProperty.call(record, key)) count += 1;
  }
  return count;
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

  const isArray = Array.isArray(value);
  const count = isArray ? (value as unknown[]).length : keyCount(value);
  // Children are made only while the budget lasts: a million-entry array is never copied whole.
  const children: ReactNode[] = [];
  let stopped = false;
  if (isArray) {
    const items = value as unknown[];
    for (let index = 0; index < items.length; index += 1) {
      if (budget.left <= 0) {
        stopped = true;
        break;
      }
      budget.left -= 1;
      children.push(
        <ValueNode key={index} name={String(index)} value={items[index]} depth={depth + 1} budget={budget} />,
      );
    }
  } else {
    const record = value as Record<string, unknown>;
    for (const key in record) {
      if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
      if (budget.left <= 0) {
        stopped = true;
        break;
      }
      budget.left -= 1;
      children.push(<ValueNode key={key} name={key} value={record[key]} depth={depth + 1} budget={budget} />);
    }
  }

  return (
    <details open={depth === 0} className="min-w-0">
      <summary className="focus-ring cursor-pointer rounded py-0.5 select-text">
        {prefix}
        <span className="text-fg-muted">{isArray ? `[${count}]` : `{${count}}`}</span>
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
      <ValueNode value={value} depth={0} budget={{ left: MAX_NODES - 1 }} />
    </div>
  );
}
