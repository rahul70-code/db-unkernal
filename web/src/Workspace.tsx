import { useEffect, useRef, useState } from "react";
import { Bot, DbIcon, type Mood } from "./Bot.tsx";
import { canConnect, connectionToken, DOWNLOAD, publicRelay, relay, tunnelUrl, unreachableFromPublic } from "./bridge.ts";
import { Console, type Line } from "./Console.tsx";
import { call } from "./client.ts";
import { ConnectForm, type Profile } from "./ConnectForm.tsx";

const DEMO: Profile = {
  engine: "demo", name: "demo", host: "browser", port: 0, user: "demo",
  database: "instagram", tls: "disable", caPem: "", readOnly: false,
};
import { Editor, type EditorHandle } from "./Editor.tsx";
import { engineOf, type Engine } from "./engines.ts";
import { HELP, metaCommand, textTable, toCsv, toJson, type Cell, type ResultSet, type Schema } from "./format.ts";
import { Grid } from "./Grid.tsx";
import { History } from "./History.tsx";
import { Loader } from "./Loader.tsx";
import { identity, keyIdentity, notifyProfiles, upsertProfile } from "./profiles.ts";
import { getHistory, remember, type SavedTab } from "./saved.ts";
import { Splitter } from "./Splitter.tsx";
import { forgetPassword, loadPassword, savePassword } from "./vault.ts";
import type { QueryEvent } from "./protocol.ts";


export interface TabMeta {
  title: string;
  connected: boolean;
  busy: boolean;
}

interface Props {
  sidebar: boolean;
  onToggleSidebar: () => void;
  onMeta: (meta: TabMeta) => void;
  /** What this tab held before the page was reloaded. */
  saved: SavedTab;
  onSave: (changes: Partial<SavedTab>) => void;
  /** A saved database picked in the side panel for this tab. */
  request?: { profile: Profile; nonce: number };
}

interface Session {
  handle: number;
  title: string;
  label: string;
  database: string;
  readOnly: boolean;
  engine: Engine;
}

function collect(results: ResultSet[]) {
  let current: ResultSet | undefined;
  return (event: QueryEvent) => {
    if (event.type === "columns") {
      current = { columns: event.names, rows: [], affected: 0, truncated: false };
      results.push(current);
    } else if (event.type === "rows") {
      for (const row of event.rows as Cell[][]) current!.rows.push(row);
    } else {
      // Statements without rows (INSERT, CREATE, …) have no columns event.
      if (!current) results.push((current = { columns: [], rows: [], affected: 0, truncated: false }));
      current.affected = Number(event.affected);
      current.truncated = event.truncated;
      current = undefined;
    }
  };
}

function download(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = Object.assign(document.createElement("a"), { href: url, download: name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const typeIcon = (type: string) =>
  /int|numeric|real|double|serial|money/.test(type) ? "#"
  : /time|date|interval/.test(type) ? "◷"
  : /bool/.test(type) ? "◐"
  : /char|text/.test(type) ? "T"
  : "◇";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** One tab: its own connection, editor, results and console. */
export function Workspace({ sidebar, onToggleSidebar, onMeta, saved, onSave, request }: Props) {
  const [session, setSession] = useState<Session>();
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState("");
  const [schema, setSchema] = useState<Schema>({});
  const [results, setResults] = useState<ResultSet[]>([]);
  const [active, setActive] = useState(0);
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState("");
  const [limit, setLimit] = useState(saved.limit ?? 1000);
  const [profile, setProfile] = useState(saved.profile);
  const sqlText = useRef(saved.sql ?? engineOf(saved.profile?.engine).starter);
  // The kind of database the editor text was written for.
  const sqlEngine = useRef(saved.profile?.engine ?? "postgres");
  const [, setVersion] = useState(0);
  const [view, setView] = useState<"results" | "console" | "history">("results");
  const [lines, setLines] = useState<Line[]>([]);
  const [filter, setFilter] = useState("");
  const log = (...added: Line[]) => setLines((all) => [...all, ...added].slice(-300));
  const editor = useRef<EditorHandle>(null);
  const history = useRef<string[]>([]);
  const [form, setForm] = useState(0);
  // The live connection. Late replies from a closed or replaced one are ignored.
  const live = useRef<{ handle: number; label: string; running: boolean } | null>(null);
  const closed = useRef(false);

  const release = () => {
    const current = live.current;
    live.current = null;
    if (!current) return;
    const { handle } = current;
    if (current.running) void call({ method: "cancel", handle }).catch(() => {});
    void call({ method: "disconnect", handle });
  };
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
      release();
    };
  }, []);
  useEffect(() => {
    onMeta({ title: session?.label ?? (profile ? profile.name || `${profile.database}@${profile.host}` : "New connection"), connected: !!session, busy: running || connecting });
  }, [session, running, connecting, profile]);

  async function loadSchema(handle: number) {
    const fields = await call<{ container: string; name: string; kind: string }[]>({ method: "schema", handle });
    const tables: Schema = {};
    for (const { container, name, kind } of fields) (tables[container] ??= []).push([name, kind]);
    setSchema(tables);
  }

  async function connect(profile: Profile, password: string, keep?: boolean, clientKey = "") {
    setError("");
    if (publicRelay && profile.engine !== "demo" && unreachableFromPublic(profile.host))
      return setError(`This website cannot reach ${profile.host}: it is on your computer or a private network.\nDownload the helper to connect to it: ${DOWNLOAD}`);
    if (!canConnect && profile.engine !== "demo") return setError("Not paired with a helper. Open the db-unkernal app, or the link the bridge printed.");
    setConnecting(true);
    try {
      const token = profile.engine === "demo" ? "" : await connectionToken();
      const handle = await call<number>({
        method: "connect",
        options: {
          engine: profile.engine ?? "postgres",
          authDatabase: profile.authDatabase ?? "",
          bridgeUrl: tunnelUrl(profile.host, profile.port),
          token,
          host: profile.host,
          user: profile.user,
          password,
          database: profile.database,
          tls: profile.tls,
          caPem: profile.caPem.trim() || undefined,
          tlsServerName: profile.tls === "disable" ? undefined : profile.tlsServerName || undefined,
          // Only with Verify: these fields are hidden in the other modes.
          clientCertPem: profile.tls === "verify" ? profile.clientCertPem?.trim() || undefined : undefined,
          clientKeyPem: profile.tls === "verify" ? clientKey.trim() || undefined : undefined,
          readOnly: profile.readOnly,
        },
      });
      if (closed.current) return void call({ method: "disconnect", handle });
      live.current = { handle, label: profile.name || `${profile.database}@${profile.host}`, running: false };
      setProfile(profile);
      const engine = engineOf(profile.engine);
      if ((profile.engine ?? "postgres") !== sqlEngine.current) {
        sqlEngine.current = profile.engine ?? "postgres";
        sqlText.current = engine.starter;
        onSave({ sql: engine.starter });
        setResults([]);
      }
      onSave({ profile });
      // `keep` is undefined when connecting from the side panel: leave storage as it is.
      if (keep) {
        upsertProfile(profile);
        Promise.all([savePassword(identity(profile), password), clientKey && savePassword(keyIdentity(profile), clientKey)])
          .then(notifyProfiles)
          .catch(() => setError("Connected, but this browser could not save the password."));
      } else if (keep === false) {
        forgetPassword(identity(profile));
        forgetPassword(keyIdentity(profile));
        notifyProfiles();
      }
      const label = profile.name || `${profile.database}@${profile.host}`;
      // Oldest first, so ↑ in the console recalls the most recent statement.
      history.current = getHistory().filter((e) => e.connection === label).map((e) => e.sql).reverse();
      setLines([{ kind: "info", text: `Connected to ${profile.database} on ${profile.host}:${profile.port}\n\n${HELP}` }]);
      setSession({ handle, label, database: profile.database, readOnly: profile.readOnly, engine, title: profile.engine === "demo" ? "demo database · in this tab" : `${profile.user ? `${profile.user}@` : ""}${profile.host}${profile.database ? `/${profile.database}` : `:${profile.port}`}` });
      loadSchema(handle).catch((e) => setError(message(e)));
    } catch (e) {
      setError(message(e));
    } finally {
      setConnecting(false);
    }
  }

  // Opening from the side panel: fill the form, and connect if the password is remembered.
  useEffect(() => {
    if (!request || session || connecting) return;
    setProfile(request.profile);
    setError("");
    setForm(request.nonce);
    void Promise.all([loadPassword(identity(request.profile)), loadPassword(keyIdentity(request.profile))]).then(
      ([password, clientKey]) => {
        if (password !== undefined && !closed.current) void connect(request.profile, password, undefined, clientKey);
      },
    );
  }, [request?.nonce]);

  function disconnect() {
    release();
    setRunning(false);
    setSession(undefined);
    setSchema({});
    setResults([]);
    setError("");
    setStatus("");
    setLines([]);
    setView("results");
    setFilter("");
  }

  const cancel = () => {
    if (session) call({ method: "cancel", handle: session.handle }).catch((e) => setError(message(e)));
  };

  function command(input: string) {
    const prompt: Line = { kind: "input", text: `${session!.engine.prompt(session!.database)} ${input}` };
    if (input === "\\clear") return setLines([]);
    if (input.startsWith("\\")) return log(prompt, { kind: "output", text: metaCommand(input, schema) });
    void run(input);
  }

  async function run(typed?: string) {
    if (!session || running) return;
    const sql = (typed ?? editor.current!.text()).trim();
    if (!sql) return;
    if (session.engine.destructive(sql) && !confirm("This can destroy data. Run it?")) return;
    const connection = live.current;
    if (!connection) return;
    const stale = () => live.current !== connection;
    connection.running = true;
    setRunning(true);
    setError("");
    setStatus("Running…");
    const sets: ResultSet[] = [];
    const add = collect(sets);
    setResults([]);
    setActive(0);
    log({ kind: "input", text: `${session.engine.prompt(session.database)} ${sql}` });
    const started = performance.now();
    try {
      await call({ method: "query", handle: session.handle, sql, limit }, (event) => {
        if (stale()) return;
        add(event);
        setResults([...sets]);
        setVersion((v) => v + 1);
      });
      if (stale()) return;
      const took = `Finished in ${Math.round(performance.now() - started)} ms`;
      setStatus(took);
      const returned = sets.reduce((n, set) => n + set.rows.length, 0);
      remember({ sql, at: Date.now(), connection: connection.label, ok: true, summary: `${returned} rows, ${took.slice("Finished in ".length)}` });
      log(
        ...sets.map((set): Line => ({ kind: "output", text: set.columns.length ? textTable(set) : `OK, ${set.affected} rows affected` })),
        { kind: "info", text: took },
      );
      if (session.engine.changesSchema(sql)) loadSchema(session.handle).catch((e) => setError(message(e)));
    } catch (e) {
      if (stale()) return;
      setError(message(e));
      setStatus("Failed");
      remember({ sql, at: Date.now(), connection: connection.label, ok: false, summary: message(e).split("\n")[0].slice(0, 120) });
      log({ kind: "error", text: message(e) });
    } finally {
      connection.running = false;
      if (!stale()) setRunning(false);
    }
  }

  if (!session) return <ConnectForm key={form} busy={connecting} error={error} onConnect={connect} initial={profile}
    hasBridge={canConnect} onDemo={() => void connect(DEMO, "")} />;

  const result = results[active];
  const waiting = running && results.every((set) => set.rows.length === 0);
  const editorTables = Object.fromEntries(Object.entries(schema).map(([t, cols]) => [t, cols.map(([c]) => c)]));
  const tables = Object.entries(schema).filter(([t]) => t.toLowerCase().includes(filter.toLowerCase()));
  const mood: Mood = running ? "busy" : error ? "error" : status.startsWith("Finished") ? "ok" : "idle";
  const say = {
    idle: `Hi! ${session.engine.hint}, or press ▶ on a card to start.`,
    busy: "Running your query…",
    error: "That didn't work. The details are below.",
    ok: result?.columns.length
      ? `Got ${result.rows.length.toLocaleString()} ${result.rows.length === 1 ? "row" : "rows"} back.`
      : `Done. ${result?.affected ?? 0} rows affected.`,
  }[mood];
  const preview = (table: string) => {
    editor.current!.replace(session.engine.preview(table));
  };

  return (
    <div className={sidebar ? "workbench" : "workbench collapsed"}>
      <header>
        <button className="toggle" aria-pressed={sidebar} title="Show or hide tables (⌘/Ctrl+B)" onClick={onToggleSidebar}>
          <span aria-hidden="true">☰</span> Tables
        </button>
        <span className="pill"><i className={running ? "dot busy" : "dot"} />{session.title}</span>
        {session.readOnly && <span className="badge warn">read-only</span>}
        <span className="spacer" />
        <button onClick={disconnect}>Disconnect</button>
      </header>
      <nav aria-label="Schema" inert={!sidebar}>
        <div className="nav-head">
          <span className="label">{session.engine.containers} · {Object.keys(schema).length}</span>
          <button className="ghost" title="Refresh schema" aria-label="Refresh schema"
            onClick={() => loadSchema(session.handle).catch((e) => setError(message(e)))}>⟳</button>
        </div>
        <input aria-label="Filter cards" placeholder="filter…" value={filter} onChange={(e) => setFilter(e.target.value)} />
        {tables.map(([table, columns], index) => (
          <details key={table} style={{ animationDelay: `${Math.min(index, 12) * 40}ms` }} className="card-table" open={Object.keys(schema).length <= 8}>
            <summary>
              <DbIcon />
              <span title={table}>{table}</span>
              <button className="ghost" title="Write a SELECT for this table" aria-label={`Query ${table}`}
                onClick={(e) => (e.preventDefault(), preview(table))}>▶</button>
            </summary>
            <ul>
              {columns.map(([name, type]) => (
                <li key={name} title={`${name}: ${type}`}><i>{typeIcon(type)}</i>{name}<span>{type}</span></li>
              ))}
            </ul>
          </details>
        ))}
        {tables.length === 0 && <p className="muted">Nothing to show.</p>}
      </nav>
      <aside>
        <Bot mood={mood} say={say} />
        <div className="beam" aria-hidden="true">✦ ⟶</div>
      </aside>
      <div className="sql-column">
        <div className={running ? "panel editor-panel busy" : "panel editor-panel"}>
          <div className="panel-head">
            <span className="file"><DbIcon />{session.engine.title}</span>
            <span className="spacer" />
            <label>Row limit
              <select value={limit} onChange={(e) => (setLimit(Number(e.target.value)), onSave({ limit: Number(e.target.value) }))}>
                {[100, 1000, 10000, 100000].map((n) => <option key={n}>{n}</option>)}
              </select>
            </label>
            <button disabled={!running || !session.engine.canCancel} onClick={cancel}
              title={session.engine.canCancel ? undefined : "This database cannot cancel a running request"}>Cancel</button>
            <button className="play" aria-label="Run query" title="Run (⌘/Ctrl+Enter)" onClick={() => run()} disabled={running}>
              {running ? <span className="spinner" /> : "▶"}
            </button>
          </div>
          <Editor key={session.handle} language={session.engine.language} ref={editor} onRun={() => run()} tables={editorTables} initial={sqlText.current}
            onChange={(sql) => {
              sqlText.current = sql;
              onSave({ sql });
            }} />
        </div>
        <div className={`outcome ${mood}`}>
          {mood === "ok" ? "✓ Query ran successfully!" : mood === "error" ? "✕ Query failed" : mood === "busy" ? "◌ Running…" : "⌘↵ to run"}
        </div>
      </div>
        <section>
        <div className={running ? "panel output-panel busy" : "panel output-panel"}>
          <div className="panel-head">
            <div className="tabs">
              <button aria-pressed={view === "results"} onClick={() => setView("results")}>Results</button>
              <button aria-pressed={view === "console"} onClick={() => setView("console")}>Console</button>
              <button aria-pressed={view === "history"} onClick={() => setView("history")}>History</button>
            </div>
            <span className="spacer" />
            {view === "results" && (
              <>
                <button className="ghost" disabled={!result?.columns.length} onClick={() => download("result.csv", toCsv(result), "text/csv")}>CSV</button>
                <button className="ghost" disabled={!result?.columns.length} onClick={() => download("result.json", toJson(result), "application/json")}>JSON</button>
              </>
            )}
          </div>
          {view === "history" ? (
            <History onPick={(sql) => {
              // The previous run's outcome does not describe the query now on screen.
              if (!running) setStatus("");
              if (!running) setError("");
              editor.current!.open(sql);
            }} />
          ) : view === "console" ? (
            <Console history={history.current} lines={lines} prompt={session.engine.prompt(session.database)} running={running} onSubmit={command} onCancel={cancel} />
          ) : (
            <>
              {error && <pre className="error" role="alert">{error}</pre>}
              {results.length > 1 && (
                <div className="tabs sets">
                  {results.map((_, i) => (
                    <button key={i} aria-pressed={i === active} onClick={() => setActive(i)}>Result {i + 1}</button>
                  ))}
                </div>
              )}
              {waiting && <Loader />}
              {result && !waiting && (
                <>
                  <div className="summary">
                    {result.columns.length
                      ? `${result.rows.length} rows${result.truncated ? " (limit reached; more were discarded)" : ""}`
                      : `${result.affected} rows affected`}
                  </div>
                  {result.columns.length > 0 && <Grid result={result} />}
                </>
              )}
              {!result && !error && !running && <div className="empty">Press ⌘↵ to run a query</div>}
            </>
          )}
        </div>
      </section>
      <Splitter />
      <footer>
        <span role="status">{status || "Ready"}</span>
        <span className="spacer" />
        <span>{session.handle < 0 ? "PostgreSQL (PGlite/wasm) · no server, no bridge" : `${session.engine.label} · rust/wasm driver · ${publicRelay ? "public relay" : relay ? "private relay" : "local bridge"}`}</span>
      </footer>
    </div>
  );
}
