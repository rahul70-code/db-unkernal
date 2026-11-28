import { useId } from "react";

export type Mood = "idle" | "busy" | "ok" | "error";

export function DbIcon() {
  return (
    <svg className="db-icon" viewBox="0 0 16 16" aria-hidden="true">
      <ellipse cx="8" cy="3.5" rx="6" ry="2.5" />
      <path d="M2 5.2c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5v2.6c0 1.4-2.7 2.5-6 2.5S2 9.2 2 7.8zM2 9.5c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5v2.6c0 1.4-2.7 2.5-6 2.5s-6-1.1-6-2.5z" />
    </svg>
  );
}

const faces: Record<Mood, { eyes: string; mouth: string }> = {
  idle: { eyes: "M58 66q7-9 14 0M88 66q7-9 14 0", mouth: "M70 80q10 9 20 0" },
  busy: { eyes: "M58 64h14M88 64h14", mouth: "M73 82h14" },
  ok: { eyes: "M58 67q7-11 14 0M88 67q7-11 14 0", mouth: "M68 78q12 14 24 0" },
  error: { eyes: "M59 60l12 10M71 60l-12 10M89 60l12 10M101 60l-12 10", mouth: "M70 85q10-8 20 0" },
};

/** A speech bubble and a small robot that reflect what the app is doing. */
export function Bot({ mood, say }: { mood: Mood; say: string }) {
  // Unique per robot: a gradient inside a hidden tab would not paint in the others.
  const shell = useId();
  const fill = `url(#${shell})`;
  return (
    <div className={`bot ${mood}`}>
      <div aria-live="polite">
        <p key={say} className="bubble">{say}</p>
      </div>
      <svg viewBox="0 0 160 200" aria-hidden="true">
        <defs>
          <linearGradient id={shell} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#f4f8ff" />
            <stop offset="1" stopColor="#7f9bd4" />
          </linearGradient>
        </defs>
        <path d="M80 26V12" stroke="#9db8f0" strokeWidth="3" />
        <circle className="antenna" cx="80" cy="10" r="6" />
        <rect x="22" y="56" width="14" height="30" rx="7" fill={fill} />
        <rect x="124" y="56" width="14" height="30" rx="7" fill={fill} />
        <rect x="30" y="26" width="100" height="86" rx="38" fill={fill} />
        <rect x="44" y="44" width="72" height="52" rx="22" fill="#0a1230" />
        <g className="face">
          <path d={faces[mood].eyes} />
          <path d={faces[mood].mouth} />
        </g>
        <path d="M48 124q32-14 64 0l-8 42q-24 20-48 0z" fill={fill} />
        <path d="M50 130q-24 8-22 34M110 130q20 4 30-18" fill="none" stroke={fill} strokeWidth="12" strokeLinecap="round" />
        <circle cx="80" cy="143" r="9" className="core" />
        <ellipse cx="80" cy="190" rx="38" ry="5" className="shadow" />
      </svg>
    </div>
  );
}
