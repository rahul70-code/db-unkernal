import { useVirtualizer } from "@tanstack/react-virtual";
import { useRef } from "react";
import type { ResultSet } from "./format.ts";

const ROW = 26;
const WIDTH = 180;

export function Grid({ result }: { result: ResultSet }) {
  const scroller = useRef<HTMLDivElement>(null);
  const rows = useVirtualizer({
    count: result.rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW,
    overscan: 20,
  });
  const template = { gridTemplateColumns: `64px repeat(${result.columns.length}, ${WIDTH}px)` };

  return (
    <div className="grid" ref={scroller}>
      <div className="row head" style={template}>
        <span className="num">#</span>
        {result.columns.map((name, i) => (
          <span key={i} title={name}>{name}</span>
        ))}
      </div>
      <div style={{ height: rows.getTotalSize(), position: "relative" }}>
        {rows.getVirtualItems().map((item) => (
          <div key={item.key} className="row" style={{ ...template, position: "absolute", top: item.start }}>
            <span className="num">{item.index + 1}</span>
            {result.rows[item.index].map((value, i) =>
              value === null ? (
                <span key={i} className="null">NULL</span>
              ) : (
                <span key={i} title={value.slice(0, 2000)} onDoubleClick={() => void navigator.clipboard.writeText(value)}>
                  {value.slice(0, 500)}
                </span>
              ),
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
