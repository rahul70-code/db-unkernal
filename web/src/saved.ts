// What survives a reload, in localStorage. Never passwords or result rows.
import type { Profile } from "./ConnectForm.tsx";

export interface SavedTab {
  id: number;
  profile?: Profile;
  sql?: string;
  limit?: number;
}

export interface HistoryEntry {
  sql: string;
  /** Milliseconds since the epoch. */
  at: number;
  connection: string;
  ok: boolean;
  summary: string;
}

const TABS = "dbu.session";
const HISTORY = "dbu.history";
const MAX_ENTRIES = 200;
const MAX_SQL = 20_000;

/** Best effort: text that may carry a credential is not written to disk. */
export const looksSensitive = (sql: string) =>
  /password|passwd|\bpwd\b|secret|api[_-]?key|token|identified\s+by|requirepass|masterauth|:\/\/[^\s/]+:[^\s/]+@/i.test(sql) ||
  /^\s*(auth|hello|acl\s+setuser)\b/im.test(sql);

export const addEntry = (entries: HistoryEntry[], entry: HistoryEntry): HistoryEntry[] =>
  looksSensitive(entry.sql) || entry.sql.length > MAX_SQL ? entries : [entry, ...entries].slice(0, MAX_ENTRIES);

function read<T>(key: string, fallback: T): T {
  try {
    return (JSON.parse(localStorage.getItem(key) ?? "null") as T) ?? fallback;
  } catch {
    return fallback;
  }
}

// Storage can be full or blocked; saving is a convenience and must not break the app.
function write(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

export function loadTabs(): { tabs: SavedTab[]; active: number } {
  const saved = read<{ tabs?: SavedTab[]; active?: number }>(TABS, {});
  const tabs = Array.isArray(saved.tabs) && saved.tabs.length ? saved.tabs : [{ id: 1 }];
  return { tabs, active: tabs.some((t) => t.id === saved.active) ? saved.active! : tabs[0].id };
}

export const saveTabs = (tabs: SavedTab[], active: number) =>
  write(TABS, {
    active,
    tabs: tabs.map((t) => (t.sql && (looksSensitive(t.sql) || t.sql.length > MAX_SQL) ? { ...t, sql: undefined } : t)),
  });

let history: HistoryEntry[] | undefined;
const listeners = new Set<() => void>();
export const getHistory = () => (history ??= read<HistoryEntry[]>(HISTORY, []));
export const subscribeHistory = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
function setHistory(next: HistoryEntry[]) {
  history = next;
  write(HISTORY, next);
  listeners.forEach((listener) => listener());
}
export const remember = (entry: HistoryEntry) => setHistory(addEntry(getHistory(), entry));
export const clearHistory = () => setHistory([]);
