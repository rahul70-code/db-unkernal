// The in-browser Postgres parses arrays into JavaScript; show them the way Postgres writes them.
export function pgText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) return typeof value === "object" ? JSON.stringify(value) : String(value);
  const item = (v: unknown) => {
    if (Array.isArray(v)) return pgText(v)!;
    const text = pgText(v);
    if (text === null) return "NULL";
    return text === "" || /[{}",\\\s]/.test(text) || /^null$/i.test(text) ? `"${text.replace(/["\\]/g, "\\$&")}"` : text;
  };
  return `{${value.map(item).join(",")}}`;
}
