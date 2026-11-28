import { useEffect, useRef, useState, type KeyboardEvent } from "react";

export interface Line {
  kind: "input" | "output" | "info" | "error";
  text: string;
}

interface Props {
  lines: Line[];
  prompt: string;
  running: boolean;
  /** Owned by the tab. Kept in memory only, so secrets never reach disk. */
  history: string[];
  onSubmit: (input: string) => void;
  onCancel: () => void;
}

export function Console({ lines, prompt, running, history, onSubmit, onCancel }: Props) {
  const [input, setInput] = useState("");
  const [at, setAt] = useState(history.length);
  const scroller = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);

  useEffect(() => {
    scroller.current!.scrollTop = scroller.current!.scrollHeight;
  }, [lines]);
  useEffect(() => field.current?.focus(), []);

  function key(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && input.trim() && !running) {
      history.push(input.trim());
      setAt(history.length);
      setInput("");
      onSubmit(input.trim());
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      const next = Math.min(history.length, Math.max(0, at + (e.key === "ArrowUp" ? -1 : 1)));
      setAt(next);
      setInput(history[next] ?? "");
    } else if (e.key === "c" && e.ctrlKey && running) {
      onCancel();
    }
  }

  return (
    <div className="console" ref={scroller} onClick={() => getSelection()?.isCollapsed && field.current?.focus()}>
      {lines.map((line, i) => (
        <pre key={i} className={line.kind}>{line.text}</pre>
      ))}
      <div className="prompt">
        <span>{running ? "…" : prompt}</span>
        <input ref={field} aria-label="Console command" value={input} spellCheck={false} autoComplete="off"
          onChange={(e) => setInput(e.target.value)} onKeyDown={key} />
      </div>
    </div>
  );
}
