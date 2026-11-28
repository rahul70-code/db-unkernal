import { useState, useSyncExternalStore } from "react";
import { clearHistory, getHistory, subscribeHistory } from "./saved.ts";

export function History({ onPick }: { onPick: (sql: string) => void }) {
  const entries = useSyncExternalStore(subscribeHistory, getHistory);
  const [filter, setFilter] = useState("");
  const [picked, setPicked] = useState<number>();
  const wanted = filter.toLowerCase();
  const shown = entries.filter((e) => `${e.sql} ${e.connection}`.toLowerCase().includes(wanted));

  if (entries.length === 0) return <div className="empty">Queries you run are listed here.</div>;
  return (
    <div className="history">
      <div className="history-head">
        <input aria-label="Search history" placeholder="search history…" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <button className="ghost" onClick={() => confirm("Delete the saved query history?") && clearHistory()}>Clear history</button>
      </div>
      <ul>
        {shown.map((entry, i) => (
          <li key={`${entry.at}-${i}`}>
            <button title="Open this query in the editor" aria-current={picked === entry.at}
              onClick={() => (setPicked(entry.at), onPick(entry.sql))}>
              <code>{entry.sql.slice(0, 300)}</code>
              <small className={entry.ok ? "ok" : "failed"}>
                {entry.ok ? "✓" : "✕"} {entry.connection} · {entry.summary} · {new Date(entry.at).toLocaleString()}
                {picked === entry.at && <b> · opened in editor ↑</b>}
              </small>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
