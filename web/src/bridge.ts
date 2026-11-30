// Where the bridge is, and the token that pairs this page with it.

/** True when a shared relay served this page; it marks the HTML it sends. */
const mark = document.querySelector('meta[name="dbu-relay"]')?.getAttribute("content");
export const relay = mark !== undefined;
/** A relay anyone may use, without signing in. */
export const publicRelay = mark === "public";
/** True when the page itself came from this computer, normally from the bridge. */
const local = ["127.0.0.1", "localhost"].includes(location.hostname);
/** A hosted copy of the UI talks to the helper on this computer. */
export const hosted = !local && !relay;
const bridge = local || relay ? location.host : "127.0.0.1:7432";
const scheme = relay && location.protocol === "https:" ? "wss" : "ws";
const KEY = relay ? "dbu.relayToken" : "dbu.token";

export const DOWNLOAD = "https://github.com/rahul70-code/db-unkernal/releases/latest";

// The bridge passes its token in the URL fragment, which is never sent to a server.
function takeToken(): string {
  // A hosted page remembers the helper between visits; a local one only for this window.
  const store = hosted ? localStorage : sessionStorage;
  const fresh = new URLSearchParams(location.hash.slice(1)).get("token");
  if (fresh) {
    store.setItem(KEY, fresh);
    history.replaceState(null, "", location.pathname);
  }
  return store.getItem(KEY) ?? "";
}
export const token = publicRelay ? "" : takeToken();
/** Whether this page can open database connections at all. */
export const canConnect = publicRelay || token !== "";

/** A public relay hands out short-lived passes; everyone else uses their token. */
export async function connectionToken(): Promise<string> {
  if (!publicRelay) return token;
  const reply = await fetch("/pass", { cache: "no-store" });
  if (!reply.ok) throw new Error("The relay refused this page. Reload and try again.");
  return reply.text();
}

/** A public server has no route to these, so say so before trying. */
export function unreachableFromPublic(host: string): boolean {
  const name = host.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return /^(localhost|::1|0\.0\.0\.0)$|\.(localhost|local|internal|lan)$/.test(name) ||
    /^(127|10)\.\d+\.\d+\.\d+$|^192\.168\.\d+\.\d+$|^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$|^169\.254\.\d+\.\d+$/.test(name) ||
    /^f[cd][0-9a-f]{2}:|^fe80:/.test(name);
}

export const tunnelUrl = (host: string, port: number) =>
  `${scheme}://${bridge}/tunnel?${new URLSearchParams({ host, port: String(port) })}`;

export async function helperRunning(): Promise<boolean> {
  try {
    const reply = await fetch(`http://${bridge}/health`, { signal: AbortSignal.timeout(3000) });
    return (await reply.text()).startsWith("db-unkernal-bridge");
  } catch {
    return false;
  }
}

/** Checks a relay access token and, if good, keeps it for this window only. */
export async function signIn(accessToken: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{32,}$/.test(accessToken)) return false;
  const reply = await fetch("/health", { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!reply.ok) return false;
  sessionStorage.setItem(KEY, accessToken);
  location.reload();
  return true;
}

export function signOut() {
  sessionStorage.removeItem(KEY);
  location.reload();
}

export function stopHelper() {
  new WebSocket(`ws://${bridge}/quit`, ["dbu.v1", `token.${token}`]);
}
