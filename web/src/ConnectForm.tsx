import { useEffect, useRef, useState, type FormEvent } from "react";
import { Bot } from "./Bot.tsx";
import { identity, notifyProfiles, upsertProfile } from "./profiles.ts";
import { forgetPassword, hasPassword, loadPassword, savePassword } from "./vault.ts";

export interface Profile {
  name: string;
  host: string;
  port: number;
  user: string;
  database: string;
  tls: "disable" | "verify" | "no-verify";
  caPem: string;
  readOnly: boolean;
}

const blank: Profile = {
  name: "", host: "localhost", port: 5432, user: "postgres",
  database: "postgres", tls: "verify", caPem: "", readOnly: true,
};

interface Props {
  busy: boolean;
  error: string;
  onConnect: (profile: Profile, password: string, remember: boolean) => void;
  initial?: Profile;
}

export function ConnectForm({ busy, error, onConnect, initial }: Props) {
  const [profile, setProfile] = useState<Profile>(initial ?? blank);
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(() => hasPassword(identity(initial ?? blank)));
  const typed = useRef(false);
  useEffect(() => {
    // Fill in a remembered password, unless the user has started typing one.
    if (initial) void loadPassword(identity(initial)).then((p) => p !== undefined && !typed.current && setPassword(p));
  }, []);
  const set = <K extends keyof Profile>(key: K, value: Profile[K]) => {
    // A password filled in for one login must not follow an edit to a different one.
    if ((key === "host" || key === "port" || key === "user") && !typed.current) setPassword("");
    setProfile({ ...profile, [key]: value });
  };

  const save = async () => {
    upsertProfile(profile);
    if (remember && password) await savePassword(identity(profile), password);
    if (!remember) forgetPassword(identity(profile));
    notifyProfiles();
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onConnect(profile, password, remember);
  };

  return (
    <main className="connect">
      <Bot mood={busy ? "busy" : error ? "error" : "idle"}
        say={busy ? "Knocking on the database door…" : error ? "I couldn't get in. Check the message below the form." : "Good questions, better insights. Where is your database?"} />
      <div className="card">
        <div className="brand"><img src="/favicon.svg" alt="" /><h1>db-unkernal</h1><span className="badge">wasm</span></div>
        <p className="tagline">$ query postgres from your browser<span className="caret" /></p>
        <p className="muted">Login and TLS run on this machine.</p>
      <form onSubmit={submit}>
        <label className="wide">Name<input value={profile.name} onChange={(e) => set("name", e.target.value)} placeholder="optional" /></label>
        <label className="host">Host<input required value={profile.host} onChange={(e) => set("host", e.target.value.trim())} /></label>
        <label className="port">Port<input required type="number" min={1} max={65535} value={profile.port}
          onChange={(e) => set("port", Number(e.target.value))} /></label>
        <label>User<input required value={profile.user} onChange={(e) => set("user", e.target.value)} /></label>
        <label>Password<input type="password" autoComplete="off" value={password} onChange={(e) => ((typed.current = true), setPassword(e.target.value))} /></label>
        <label className="wide">Database<input required value={profile.database} onChange={(e) => set("database", e.target.value)} /></label>
        <label className="wide">TLS
          <select value={profile.tls} onChange={(e) => set("tls", e.target.value as Profile["tls"])}>
            <option value="verify">Verify certificate</option>
            <option value="no-verify">Encrypt, don't verify (unsafe)</option>
            <option value="disable">Off (local databases)</option>
          </select>
        </label>
        {profile.tls === "verify" && (
          <label className="wide">CA certificate<textarea rows={3} value={profile.caPem} onChange={(e) => set("caPem", e.target.value)}
            placeholder="PEM; leave empty for public certificate authorities" /></label>
        )}
        <label className="check wide"><input type="checkbox" checked={remember}
          onChange={(e) => setRemember(e.target.checked)} />Remember password (encrypted in this browser)</label>
        <label className="check wide"><input type="checkbox" checked={profile.readOnly}
          onChange={(e) => set("readOnly", e.target.checked)} />Read-only session (a guard, not a permission)</label>
        <div className="actions wide">
          <button type="submit" className="primary" disabled={busy}>{busy ? "Connecting…" : "Connect"}</button>
          <button type="button" onClick={save}>Save connection</button>
        </div>
      </form>
      {error && <pre className="error" role="alert">{error}</pre>}
      </div>
    </main>
  );
}
