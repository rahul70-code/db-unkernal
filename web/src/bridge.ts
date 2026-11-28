// Where the bridge is, and the token that pairs this page with it.

/** True when the page itself came from this computer, normally from the bridge. */
const local = ["127.0.0.1", "localhost"].includes(location.hostname);
/** A hosted copy of the UI talks to the helper on this computer. */
export const hosted = !local;
const bridge = local ? location.host : "127.0.0.1:7432";

export const DOWNLOAD = "https://github.com/rahul70-code/db-unkernal/releases/latest";

// The bridge passes its token in the URL fragment, which is never sent to a server.
function takeToken(): string {
  // A hosted page remembers the helper between visits; a local one only for this window.
  const store = hosted ? localStorage : sessionStorage;
  const fresh = new URLSearchParams(location.hash.slice(1)).get("token");
  if (fresh) {
    store.setItem("dbu.token", fresh);
    history.replaceState(null, "", location.pathname);
  }
  return store.getItem("dbu.token") ?? "";
}
export const token = takeToken();

export const tunnelUrl = (host: string, port: number) =>
  `ws://${bridge}/tunnel?${new URLSearchParams({ host, port: String(port) })}`;

export async function helperRunning(): Promise<boolean> {
  try {
    const reply = await fetch(`http://${bridge}/health`, { signal: AbortSignal.timeout(3000) });
    return (await reply.text()).startsWith("db-unkernal-bridge");
  } catch {
    return false;
  }
}

export function stopHelper() {
  new WebSocket(`ws://${bridge}/quit`, ["dbu.v1", `token.${token}`]);
}
