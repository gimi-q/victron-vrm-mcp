/** Markdown helpers for generated documents. */
import { format, resolveConfig } from "prettier";

/** Escapes a value for a table cell: pipes are column separators, newlines end the row. */
export function cell(value: string): string {
  return value.replace(/\s+/g, " ").replaceAll("|", "\\|").trim();
}

export function table(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const line = (cells: readonly string[]) => `| ${cells.map(cell).join(" | ")} |`;
  return [line(header), line(header.map(() => "---")), ...rows.map(line)].join("\n");
}

/** Formats with the repository's Prettier settings, so the committed file passes prettier --check. */
export async function formatMarkdown(markdown: string, filepath: string): Promise<string> {
  // The parser follows from the .md file path.
  return format(markdown, { ...(await resolveConfig(filepath)), filepath });
}
