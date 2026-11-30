import { useEffect, useState } from "react";
import { DOWNLOAD, helperRunning, hosted, publicRelay, relay, token } from "./bridge.ts";

/** On the connect screen: how to get the helper, or whether it is running. */
export function Helper() {
  const [running, setRunning] = useState<boolean>();
  const [copied, setCopied] = useState(false);
  const check = () => void helperRunning().then(setRunning);
  // Only ask once paired: browsers prompt before a website may reach this computer.
  useEffect(() => {
    if (hosted && token) check();
  }, []);

  if (publicRelay)
    return (
      <div className="notice caveats" role="note">
        <p><strong>Cloud databases with a public address</strong> work here, with nothing to install. Allow this
          server in your database firewall.</p>
        <p><strong>On your computer, a private network or a VPN?</strong> This site cannot reach it.{" "}
          <a href={DOWNLOAD} target="_blank" rel="noreferrer">Download the helper</a> instead.</p>
        <p>Your connection passes through this server, which records your IP address, the database address and the
          amount of data. Use a database user with limited rights. Only connect to databases you may access.</p>
      </div>
    );
  if (relay)
    return (
      <p className="notice" role="note">
        Connections go through this relay, which allows only the databases its owner listed. Keep TLS on so it cannot
        read your traffic.
      </p>
    );
  if (token && !hosted) return null;
  if (token)
    return (
      <p className="notice" role="note">
        {running === undefined ? "Looking for the helper…" : running ? "● Helper connected." : "○ The helper is not running. Open the db-unkernal app, then "}
        {running === false && <button type="button" className="ghost" onClick={check}>check again</button>}
      </p>
    );
  const command = "npx db-unkernal@latest";
  return (
    <div className="notice" role="note">
      <p>To query your own databases, run this in a terminal (macOS or Linux, needs Node.js):</p>
      <p className="command">
        <code>{command}</code>
        <button type="button" className="ghost"
          onClick={() => void navigator.clipboard.writeText(command).then(() => setCopied(true))}>
          {copied ? "Copied ✓" : "Copy"}
        </button>
      </p>
      <p>It opens its own page in your browser. Keep the terminal open; Ctrl+C stops it.</p>
      <p>No terminal? <a href={DOWNLOAD} target="_blank" rel="noreferrer">Download helper</a> (Apple Silicon Mac).</p>
    </div>
  );
}
