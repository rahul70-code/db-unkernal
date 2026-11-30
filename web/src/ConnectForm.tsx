import { useEffect, useRef, useState, type FormEvent } from "react";
import { Bot } from "./Bot.tsx";
import { publicRelay, relay } from "./bridge.ts";
import { Helper } from "./Helper.tsx";
import { ENGINES, engineOf, type EngineId } from "./engines.ts";
import { identity, keyIdentity, notifyProfiles, upsertProfile } from "./profiles.ts";
import { forgetPassword, hasPassword, loadPassword, savePassword } from "./vault.ts";

export interface Profile {
  /** Missing in connections saved before other databases existed: PostgreSQL. */
  engine?: EngineId;
  authDatabase?: string;
  name: string;
  host: string;
  port: number;
  user: string;
  database: string;
  tls: "disable" | "verify" | "no-verify";
  caPem: string;
  tlsServerName?: string;
  /** Public, so it is saved with the connection. The private key never is part of a profile. */
  clientCertPem?: string;
  readOnly: boolean;
}

const blank: Profile = {
  engine: "postgres", name: "", host: relay ? "" : "localhost", port: 5432, user: "postgres",
  database: "postgres", tls: "verify", caPem: "", readOnly: true,
};

interface Props {
  busy: boolean;
  error: string;
  onConnect: (profile: Profile, password: string, remember: boolean, clientKey: string) => void;
  initial?: Profile;
  onDemo: () => void;
  /** False when the page was not opened from a bridge. */
  hasBridge: boolean;
}

export function ConnectForm({ busy, error, onConnect, initial, onDemo, hasBridge }: Props) {
  const [profile, setProfile] = useState<Profile>(() => {
    const start = initial && initial.engine !== "demo" ? initial : blank;
    // Across the internet, an unencrypted login is never offered.
    return publicRelay && start.tls === "disable" ? { ...start, tls: "verify" } : start;
  });
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(() => hasPassword(identity(initial ?? blank)));
  const typed = useRef(false);
  const [clientKey, setClientKey] = useState("");
  useEffect(() => {
    if (initial) void loadPassword(keyIdentity(initial)).then((k) => k !== undefined && setClientKey((now) => now || k));
  }, []);
  useEffect(() => {
    // Fill in a remembered password, unless the user has started typing one.
    if (initial) void loadPassword(identity(initial)).then((p) => p !== undefined && !typed.current && setPassword(p));
  }, []);
  const set = <K extends keyof Profile>(key: K, value: Profile[K]) => {
    // A password filled in for one login must not follow an edit to a different one.
    if ((key === "host" || key === "port" || key === "user") && !typed.current) setPassword("");
    if (key === "host" || key === "port" || key === "user") setClientKey("");
    setProfile({ ...profile, [key]: value });
  };

  const save = async () => {
    upsertProfile(profile);
    if (remember && password) await savePassword(identity(profile), password);
    if (remember && clientKey) await savePassword(keyIdentity(profile), clientKey);
    if (!remember) {
      forgetPassword(identity(profile));
      forgetPassword(keyIdentity(profile));
    }
    notifyProfiles();
  };
  const engine = engineOf(profile.engine);
  function choose(id: EngineId) {
    const { port, user, database } = ENGINES[id];
    // A password typed for one kind of database should not be sent to another.
    typed.current = false;
    setPassword("");
    setClientKey("");
    setProfile({ ...profile, engine: id, port, user, database, authDatabase: "" });
  }
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onConnect(profile, password, remember, profile.tls === "verify" ? clientKey : "");
  };

  return (
    <main className="connect">
      <Bot mood={busy ? "busy" : error ? "error" : "idle"}
        say={busy ? "Knocking on the database door…" : error ? "I couldn't get in. Check the message below the form." : "Good questions, better insights. Where is your database?"} />
      <div className="card">
        <div className="brand"><img src="/favicon.svg" alt="" /><h1>db-unkernal</h1><span className="badge">wasm</span></div>
        <p className="tagline">$ query {engine.label.split(" ")[0].toLowerCase()} from your browser<span className="caret" /></p>
        <p className="muted">Login and TLS run in your browser.</p>
        <button type="button" className={hasBridge ? "demo" : "demo primary"} disabled={busy} onClick={onDemo}>
          ▶ Try in browser <small>sample data · nothing to install</small>
        </button>
        <Helper />
      <form onSubmit={submit}>
        <label className="wide">Database type
          <select value={profile.engine ?? "postgres"} onChange={(e) => choose(e.target.value as EngineId)}>
            {Object.entries(ENGINES).filter(([id]) => id !== "demo").map(([id, e]) => <option key={id} value={id}>{e.label}</option>)}
          </select>
        </label>
        <label className="wide">Name<input value={profile.name} onChange={(e) => set("name", e.target.value)} placeholder="optional" /></label>
        <label className="host">Host<input required value={profile.host} onChange={(e) => set("host", e.target.value.trim())} /></label>
        <label className="port">Port<input required type="number" min={1} max={65535} value={profile.port}
          onChange={(e) => set("port", Number(e.target.value))} /></label>
        {engine.userLabel && (
          <label>{engine.userLabel}<input required={engine.userRequired} value={profile.user}
            onChange={(e) => set("user", e.target.value)} /></label>
        )}
        <label className={engine.userLabel ? undefined : "wide"}>{engine.passwordLabel}<input type="password" autoComplete="off" value={password}
          onChange={(e) => ((typed.current = true), setPassword(e.target.value))} /></label>
        {engine.databaseLabel && (
          <label className="wide">{engine.databaseLabel}<input required={engine.databaseRequired} value={profile.database}
            onChange={(e) => set("database", e.target.value)} /></label>
        )}
        {engine.authDatabase && (
          <label className="wide">Auth database<input value={profile.authDatabase ?? ""} placeholder="admin"
            onChange={(e) => set("authDatabase", e.target.value)} /></label>
        )}
        <label className="wide">TLS
          <select value={profile.tls} onChange={(e) => set("tls", e.target.value as Profile["tls"])}>
            <option value="verify">Verify certificate</option>
            <option value="no-verify">Encrypt, don't verify (unsafe)</option>
            {!publicRelay && <option value="disable">Off (local databases)</option>}
          </select>
        </label>
        {profile.tls === "verify" && (
          <label className="wide">CA certificate<textarea rows={3} value={profile.caPem} onChange={(e) => set("caPem", e.target.value)}
            placeholder="PEM; leave empty for public certificate authorities" /></label>
        )}
        {profile.tls === "verify" && (
          <details className="wide certs" open={Boolean(profile.clientCertPem || profile.tlsServerName)}>
            <summary>Advanced TLS: client certificate</summary>
            <label>Certificate is issued to<input value={profile.tlsServerName ?? ""} placeholder="same as host"
              onChange={(e) => set("tlsServerName", e.target.value.trim())} /></label>
            <label>Client certificate<textarea rows={3} value={profile.clientCertPem ?? ""} placeholder="PEM"
              onChange={(e) => set("clientCertPem", e.target.value)} /></label>
            <label>Client private key<textarea rows={3} value={clientKey} spellCheck={false} autoComplete="off"
              placeholder="unencrypted PEM; saved only with “Remember password”, encrypted"
              onChange={(e) => setClientKey(e.target.value)} /></label>
          </details>
        )}
        <label className="check wide"><input type="checkbox" checked={remember}
          onChange={(e) => setRemember(e.target.checked)} />Remember password and key (encrypted in this browser)</label>
        <label className="check wide"><input type="checkbox" checked={profile.readOnly}
          onChange={(e) => set("readOnly", e.target.checked)} />Read-only session (a guard, not a permission)</label>
        <div className="actions wide">
          <button type="submit" className="primary" disabled={busy || !hasBridge}>{busy ? "Connecting…" : "Connect"}</button>
          <button type="button" onClick={save}>Save connection</button>
        </div>
      </form>
      {error && <pre className="error" role="alert">{error}</pre>}
      </div>
    </main>
  );
}
