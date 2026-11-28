import { useEffect, useState, type KeyboardEvent, type PointerEvent } from "react";

const KEY = "dbu.split";
const DEFAULT = 44;
const clamp = (percent: number) => Math.min(80, Math.max(20, percent));

// The share of the height taken by the editor. One value for every tab, set as CSS variables.
const read = () => clamp(Number(localStorage.getItem(KEY)) || DEFAULT);
function apply(percent: number) {
  const root = document.documentElement.style;
  root.setProperty("--editor-rows", `${percent}fr`);
  root.setProperty("--output-rows", `${100 - percent}fr`);
}
apply(read());

/** Drag handle between the editor and the output panel. */
export function Splitter() {
  const [percent, setPercent] = useState(read);
  // Another tab may have moved the split since this one rendered.
  useEffect(() => setPercent(read()), []);

  function set(next: number) {
    const value = Math.round(clamp(next) * 10) / 10;
    setPercent(value);
    apply(value);
    localStorage.setItem(KEY, String(value));
  }

  function drag(e: PointerEvent<HTMLDivElement>) {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const workbench = e.currentTarget.parentElement!;
    const header = workbench.querySelector("header")!.getBoundingClientRect();
    const footer = workbench.querySelector("footer")!.getBoundingClientRect();
    set(((e.clientY - header.bottom) / (footer.top - header.bottom)) * 100);
  }

  function key(e: KeyboardEvent) {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    set(read() + (e.key === "ArrowUp" ? -4 : 4));
  }

  return (
    <div className="splitter" role="separator" aria-orientation="horizontal" aria-label="Resize editor and results"
      aria-valuemin={20} aria-valuemax={80} aria-valuenow={Math.round(percent)} tabIndex={0}
      title="Drag to resize. Double-click to reset."
      onPointerDown={(e) => (e.preventDefault(), e.currentTarget.setPointerCapture(e.pointerId))}
      onPointerMove={drag} onDoubleClick={() => set(DEFAULT)} onKeyDown={key} />
  );
}
