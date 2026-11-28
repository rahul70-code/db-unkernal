export type Cell = string | null;

export interface ResultSet {
  columns: string[];
  rows: Cell[][];
  affected: number;
  truncated: boolean;
}

// Spreadsheets run cells that start like formulas; plain numbers are left alone.
const csvCell = (value: Cell) => {
  if (value === null) return "";
  const text = /^[=+\-@\t\r]/.test(value) && Number.isNaN(Number(value)) ? `'${value}` : value;
  return /[",\r\n]/.test(text) || text === "" ? `"${text.replaceAll('"', '""')}"` : text;
};

export function toCsv(result: ResultSet): string {
  return [result.columns, ...result.rows].map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

export function toJson(result: ResultSet): string {
  // Repeated column names get a suffix so no value is silently dropped.
  const seen = new Set<string>();
  const keys = result.columns.map((name) => {
    let key = name;
    for (let i = 2; seen.has(key); i++) key = `${name}_${i}`;
    seen.add(key);
    return key;
  });
  return JSON.stringify(result.rows.map((row) => Object.fromEntries(keys.map((k, i) => [k, row[i]]))), null, 2);
}

/** A best-effort check used to ask for confirmation; it is not a security boundary. */
export function isDestructive(sql: string): boolean {
  const code = sql.replace(/--.*$/gm, " ").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/'(?:[^']|'')*'/g, "''");
  return code.split(";").some((statement) => {
    if (/\b(drop|truncate|alter)\b/i.test(statement)) return true;
    return /\b(delete\s+from|update)\b/i.test(statement) && !/\bwhere\b/i.test(statement) && !/\bfor\s+update\b/i.test(statement);
  });
}

/** psql-style text table for the console. */
export function textTable(result: ResultSet, maxRows = 100): string {
  const clip = (value: Cell) => {
    const text = value === null ? "∅" : value.replace(/\r?\n/g, "⏎").replaceAll("\t", " ");
    return text.length > 40 ? `${text.slice(0, 39)}…` : text;
  };
  const rows = result.rows.slice(0, maxRows).map((row) => row.map(clip));
  const head = result.columns.map(clip);
  const widths = head.map((name, i) => rows.reduce((w, row) => Math.max(w, row[i].length), name.length));
  const line = (cells: string[]) => cells.map((c, i) => ` ${c.padEnd(widths[i])} `).join("│").trimEnd();
  const out = [line(head), widths.map((w) => "─".repeat(w + 2)).join("┼"), ...rows.map(line)];
  if (result.rows.length > maxRows) out.push(`… ${result.rows.length - maxRows} more in the Results tab`);
  out.push(`(${result.rows.length} ${result.rows.length === 1 ? "row" : "rows"}${result.truncated ? ", limit reached" : ""})`);
  return out.join("\n");
}

export type Schema = Record<string, [name: string, type: string][]>;

export const HELP = `\\dt          list tables, collections or key groups
\\d <name>    describe one
\\clear       clear the console
\\help        this help
Anything else is sent to the database as written. ↑/↓ history, Ctrl+C cancels.`;

/** Answers a backslash command from the loaded schema, without asking the server. */
export function metaCommand(input: string, schema: Schema): string {
  const [command, name] = input.trim().replace(/;$/, "").split(/\s+/);
  const table = (columns: string[], rows: Cell[][]) =>
    textTable({ columns, rows, affected: 0, truncated: false }, Infinity);
  if (command === "\\help" || command === "\\?") return HELP;
  if (command === "\\dt") return table(["table", "columns"], Object.entries(schema).map(([t, c]) => [t, String(c.length)]));
  if (command === "\\d" && name) {
    const columns = schema[name] ?? schema[`public.${name}`];
    return columns ? table(["column", "type"], columns) : `No table named "${name}". Try \\dt.`;
  }
  return `Unknown command: ${input}. Try \\help.`;
}
