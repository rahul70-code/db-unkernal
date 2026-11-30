import { useState, type FormEvent } from "react";
import { signIn } from "./bridge.ts";

/** Shown by a relay before anything else. */
export function SignIn() {
  const [value, setValue] = useState("");
  const [error, setError] = useState("");

  function submit(e: FormEvent) {
    e.preventDefault();
    setError("");
    signIn(value.trim()).then(
      (ok) => !ok && setError("That access token was not accepted."),
      () => setError("The relay could not be reached."),
    );
  }

  return (
    <main className="connect signin">
      <div className="card">
        <div className="brand"><img src="/favicon.svg" alt="" /><h1>db-unkernal</h1><span className="badge">relay</span></div>
        <p className="muted">This is a private relay. Enter the access token you were given.</p>
        <form onSubmit={submit}>
          <label className="wide">Access token<input type="password" autoComplete="off" required value={value}
            onChange={(e) => setValue(e.target.value)} /></label>
          <button type="submit" className="primary wide">Sign in</button>
        </form>
        {error && <pre className="error" role="alert">{error}</pre>}
      </div>
    </main>
  );
}
