import { useEffect, useState } from "react";
import { DbIcon } from "./Bot.tsx";

/** Shown while a query runs and no rows have arrived yet. */
export function Loader() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const started = performance.now();
    const timer = setInterval(() => setSeconds((performance.now() - started) / 1000), 100);
    return () => clearInterval(timer);
  }, []);

  return (
    <div className="loader" role="progressbar" aria-label="Query running">
      <div className="orbit" aria-hidden="true">
        <i /><i /><i />
        <DbIcon />
      </div>
      <p>
        Running query<span className="dots" aria-hidden="true"><b>.</b><b>.</b><b>.</b></span>
        <time>{seconds.toFixed(1)} s</time>
      </p>
      <div className="skeleton" aria-hidden="true">
        {[0, 1, 2, 3].map((row) => (
          <div key={row} style={{ animationDelay: `${row * 120}ms` }}><span /><span /><span /></div>
        ))}
      </div>
    </div>
  );
}
