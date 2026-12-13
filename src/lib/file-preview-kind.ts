/** The formats the Files viewer can show as a rendered page instead of source. */
export type PreviewKind = "markdown" | "json" | "yaml" | "csv" | "html" | "svg" | "docx";

const BY_EXTENSION: Readonly<Record<string, PreviewKind>> = {
  md: "markdown",
  markdown: "markdown",
  json: "json",
  yaml: "yaml",
  yml: "yaml",
  csv: "csv",
  tsv: "csv",
  html: "html",
  htm: "html",
  svg: "svg",
  docx: "docx",
  doc: "docx",
};

/** The preview a file gets from its name, or null when it has none (source and data stay raw). */
export function previewKindOf(path: string): PreviewKind | null {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const dot = name.lastIndexOf(".");
  if (dot === -1) return null;
  return BY_EXTENSION[name.slice(dot + 1)] ?? null;
}
