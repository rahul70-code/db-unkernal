import { useEffect, useState } from "react";
import { DOWNLOAD, helperRunning, hosted, token } from "./bridge.ts";

/** On the connect screen: how to get the helper, or whether it is running. */
export function Helper() {
  const [running, setRunning] = useState<boolean>();
  const check = () => void helperRunning().then(setRunning);
  // Only ask once paired: browsers prompt before a website may reach this computer.
  useEffect(() => {
    if (hosted && token) check();
  }, []);

  if (token && !hosted) return null;
  if (token)
    return (
      <p className="notice" role="note">
        {running === undefined ? "Looking for the helper…" : running ? "● Helper connected." : "○ The helper is not running. Open the db-unkernal app, then "}
        {running === false && <button type="button" className="ghost" onClick={check}>check again</button>}
      </p>
    );
  return (
    <div className="notice" role="note">
      <p>To query your own database, you need the small db-unkernal helper on your computer.</p>
      <a className="download" href={DOWNLOAD} target="_blank" rel="noreferrer">⬇ Download helper <small>macOS · Apple Silicon</small></a>
      <p>Already installed? Open the app: it brings you back here, ready to connect.</p>
    </div>
  );
}
