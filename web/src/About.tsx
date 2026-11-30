import { useEffect, useRef, useState, type ReactNode } from "react";
import { AUTHOR, gmailLink, mailtoLink, REPO, template } from "./about.ts";
import { publicRelay, relay, signOut, stopHelper, token } from "./bridge.ts";

declare const __VERSION__: string;

const Out = ({ href, children }: { href: string; children: ReactNode }) => (
  <a href={href} target="_blank" rel="noreferrer">{children}</a>
);

const BUILT_ON: [string, string][] = [
  ["Rust", "https://www.rust-lang.org"],
  ["PGlite", "https://pglite.dev"],
  ["WebAssembly", "https://webassembly.org"],
  ["wasm-bindgen", "https://github.com/wasm-bindgen/wasm-bindgen"],
  ["tokio-postgres", "https://github.com/sfackler/rust-postgres"],
  ["rustls", "https://github.com/rustls/rustls"],
  ["axum", "https://github.com/tokio-rs/axum"],
  ["React", "https://react.dev"],
  ["CodeMirror", "https://codemirror.net"],
  ["Vite", "https://vite.dev"],
];

function Contact() {
  const [from, setFrom] = useState("");
  const [subject, setSubject] = useState(template("").subject);
  // Follows the name field until the message is edited by hand.
  const [edited, setEdited] = useState<string>();
  const body = edited ?? template(from).body;
  const [copied, setCopied] = useState(false);
  const ready = AUTHOR.email !== "";

  return (
    <form className="contact" onSubmit={(e) => (e.preventDefault(), ready && location.assign(mailtoLink(AUTHOR.email, subject, body)))}>
      <h3>Connect with me</h3>
      <label>Your name<input value={from} onChange={(e) => setFrom(e.target.value)} /></label>
      <label>Subject<input value={subject} onChange={(e) => setSubject(e.target.value)} /></label>
      <label>Message<textarea rows={7} value={body} onChange={(e) => setEdited(e.target.value)} /></label>
      <div className="actions">
        <button type="submit" className="primary" disabled={!ready}>Send with mail app</button>
        <button type="button" disabled={!ready}
          onClick={() => window.open(gmailLink(AUTHOR.email, subject, body), "_blank", "noopener,noreferrer")}>Open in Gmail</button>
        <button type="button"
          onClick={() => void navigator.clipboard.writeText(`${subject}\n\n${body}`).then(() => setCopied(true))}>
          {copied ? "Copied ✓" : "Copy"}
        </button>
      </div>
      <p className="muted">
        {ready ? "Your email app opens with this message filled in. Press send there." : "No contact email is set yet."}
      </p>
    </form>
  );
}

/** A modal dialog; Esc, the close button or a click outside dismisses it. */
export function About({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current?.showModal(), []);

  return (
    <dialog ref={dialog} className="about" aria-labelledby="about-title" onClose={onClose}
      onClick={(e) => e.target === e.currentTarget && dialog.current?.close()}>
      <div className="about-body">
        <button className="ghost close-about" aria-label="Close" onClick={() => dialog.current?.close()}>×</button>
        <h2 id="about-title">About</h2>
        <p><strong>db-unkernal</strong>: query your database from the browser. Each database protocol, its login and
          TLS are Rust compiled to WebAssembly; a small local bridge only forwards bytes.</p>
        <dl>
          {REPO && (<><dt>source</dt><dd><Out href={`https://${REPO}`}>{REPO}</Out></dd></>)}
          <dt>author</dt><dd>{AUTHOR.name}</dd>
          {AUTHOR.github && (<><dt>github</dt><dd><Out href={`https://github.com/${AUTHOR.github}`}>github.com/{AUTHOR.github}</Out></dd></>)}
          {AUTHOR.email && (<><dt>email</dt><dd><a href={`mailto:${AUTHOR.email}`}>{AUTHOR.email}</a></dd></>)}
          <dt>version</dt><dd>{__VERSION__}</dd>
          <dt>databases</dt><dd>PostgreSQL, MySQL, Redis, MongoDB, Cassandra, Qdrant</dd>
          <dt>license</dt><dd>MIT · <Out href="/third-party-notices.txt">third-party notices</Out></dd>
        </dl>
        <p>Built on {BUILT_ON.map(([name, url], i) => (
          <span key={name}>{i > 0 && (i === BUILT_ON.length - 1 ? " and " : ", ")}<Out href={url}>{name}</Out></span>
        ))}.</p>
        {relay && !publicRelay && <p><button type="button" onClick={signOut}>Sign out</button></p>}
        {token && !relay && (
          <p>
            <button type="button" onClick={() => confirm("Stop the helper? Open connections will close.") && stopHelper()}>
              Stop helper
            </button>
          </p>
        )}
        <hr />
        <Contact />
        <hr />
        <p className="muted">Made with ♥ by {AUTHOR.github ? <Out href={`https://github.com/${AUTHOR.github}`}>{AUTHOR.name}</Out> : AUTHOR.name}</p>
      </div>
    </dialog>
  );
}
