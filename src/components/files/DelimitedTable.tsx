/** The most body rows drawn; a long export still says how many it has. */
export const ROW_LIMIT = 500;

/** CSV/TSV rows as a table: the first row is the header, and a big file stops at ROW_LIMIT. */
export function DelimitedTable({ rows }: { rows: readonly string[][] }) {
  if (rows.length === 0) {
    return <p className="px-4 py-3 text-ui-sm text-fg-muted">This file is empty.</p>;
  }
  const [header, ...body] = rows;
  const shown = body.slice(0, ROW_LIMIT);
  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <table className="min-w-full border-collapse text-left text-ui-sm">
        <thead className="sticky top-0 z-10 bg-surface-2 text-caption text-fg-subtle">
          <tr>
            {header.map((cell, index) => (
              <th key={index} className="border-b border-border px-3 py-1.5 font-medium whitespace-nowrap">
                {cell || " "}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {shown.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {header.map((_, cellIndex) => (
                <td key={cellIndex} className="border-b border-border px-3 py-1.5 align-top whitespace-pre-wrap">
                  {row[cellIndex] ?? ""}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {body.length > ROW_LIMIT && (
        <p className="px-3 py-2 text-caption text-fg-subtle">
          Showing the first {ROW_LIMIT} of {body.length} rows.
        </p>
      )}
    </div>
  );
}
