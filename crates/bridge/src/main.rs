//! Local bridge: serves the UI and forwards bytes between a WebSocket and a TCP target.
//! It never parses database traffic.

use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use clap::Parser;
use serde::Deserialize;
use subtle::ConstantTimeEq;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const CSP: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; \
connect-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

#[derive(Parser)]
#[command(version, about)]
struct Args {
    /// Port on 127.0.0.1.
    #[arg(long, default_value_t = 7432)]
    port: u16,
    /// Extra web origin allowed to use the bridge, e.g. a hosted copy of the UI. Repeatable.
    #[arg(long = "allow-origin")]
    allow_origins: Vec<String>,
    /// Pairing token. A random one is generated when omitted.
    #[arg(long, env = "DBU_TOKEN", hide_env_values = true)]
    token: Option<String>,
    /// Do not open the browser.
    #[arg(long)]
    no_open: bool,
}

struct App {
    token: String,
    hosts: Vec<String>,
    origins: Vec<String>,
}

#[derive(rust_embed::Embed)]
#[folder = "../../web/dist"]
struct Assets;

#[derive(Deserialize)]
struct Target {
    host: String,
    port: u16,
}

fn random_token() -> String {
    let mut bytes = [0u8; 24];
    getrandom::fill(&mut bytes).expect("no system randomness");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

impl App {
    fn new(port: u16, token: String, extra_origins: Vec<String>) -> Self {
        let hosts = vec![format!("127.0.0.1:{port}"), format!("localhost:{port}")];
        let mut origins: Vec<String> = hosts.iter().map(|h| format!("http://{h}")).collect();
        origins.extend(extra_origins);
        Self { token, hosts, origins }
    }

    /// Rejects DNS rebinding: the request must name the loopback address.
    fn host_ok(&self, headers: &HeaderMap) -> bool {
        header_str(headers, header::HOST).is_some_and(|h| self.hosts.iter().any(|a| a == h))
    }

    /// Rejects other websites. A missing Origin is rejected too.
    fn origin_ok(&self, headers: &HeaderMap) -> bool {
        header_str(headers, header::ORIGIN).is_some_and(|o| self.origins.iter().any(|a| a == o))
    }

    fn token_ok(&self, headers: &HeaderMap) -> bool {
        header_str(headers, header::SEC_WEBSOCKET_PROTOCOL).is_some_and(|list| {
            list.split(',')
                .filter_map(|p| p.trim().strip_prefix("token."))
                .any(|t| bool::from(t.as_bytes().ct_eq(self.token.as_bytes())))
        })
    }
}

fn header_str(headers: &HeaderMap, name: header::HeaderName) -> Option<&str> {
    headers.get(name)?.to_str().ok()
}

async fn tunnel(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(target): Query<Target>,
    ws: WebSocketUpgrade,
) -> Response {
    if !(app.host_ok(&headers) && app.origin_ok(&headers) && app.token_ok(&headers)) {
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.protocols(["dbu.v1"]).on_upgrade(move |socket| forward(socket, target))
}

async fn fail(mut socket: WebSocket, reason: String) {
    // A close reason is limited to 123 bytes.
    let mut end = reason.len().min(120);
    while !reason.is_char_boundary(end) {
        end -= 1;
    }
    let frame = CloseFrame { code: 1011, reason: reason[..end].into() };
    let _ = socket.send(Message::Close(Some(frame))).await;
}

async fn forward(mut socket: WebSocket, target: Target) {
    let address = (target.host.as_str(), target.port);
    let tcp = match tokio::time::timeout(Duration::from_secs(10), TcpStream::connect(address)).await {
        Ok(Ok(tcp)) => tcp,
        Ok(Err(e)) => return fail(socket, format!("cannot reach {}:{}: {e}", target.host, target.port)).await,
        Err(_) => return fail(socket, format!("timed out reaching {}:{}", target.host, target.port)).await,
    };
    if socket.send(Message::Text("ok".into())).await.is_err() {
        return;
    }
    let (mut read, mut write) = tcp.into_split();
    let mut buf = vec![0u8; 64 * 1024];
    // One task owns the socket; each direction applies backpressure to the other side.
    loop {
        tokio::select! {
            message = socket.recv() => match message {
                Some(Ok(Message::Binary(data))) => if write.write_all(&data).await.is_err() { break },
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                _ => break,
            },
            n = read.read(&mut buf) => match n {
                Ok(n) if n > 0 => {
                    if socket.send(Message::Binary(buf[..n].to_vec().into())).await.is_err() { break }
                }
                _ => break,
            },
        }
    }
    let _ = socket.send(Message::Close(None)).await;
}

async fn asset(State(app): State<Arc<App>>, headers: HeaderMap, uri: Uri) -> Response {
    if !app.host_ok(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let path = match uri.path().trim_start_matches('/') {
        "" => "index.html",
        p => p,
    };
    match Assets::get(path) {
        Some(file) => (
            [
                (header::CONTENT_TYPE, mime_guess::from_path(path).first_or_octet_stream().to_string()),
                (header::CONTENT_SECURITY_POLICY, CSP.to_string()),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
                (header::REFERRER_POLICY, "no-referrer".to_string()),
                (header::CACHE_CONTROL, "no-cache".to_string()),
            ],
            file.data,
        )
            .into_response(),
        None => (StatusCode::NOT_FOUND, "not found (has the UI been built? see README)").into_response(),
    }
}

fn router(app: Arc<App>) -> Router {
    Router::new().route("/tunnel", get(tunnel)).fallback(get(asset)).with_state(app)
}

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let args = Args::parse();
    let token = args.token.filter(|t| !t.is_empty()).unwrap_or_else(random_token);
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, args.port));
    let listener = tokio::net::TcpListener::bind(address).await?;
    let port = listener.local_addr()?.port();
    let app = Arc::new(App::new(port, token.clone(), args.allow_origins));
    let url = format!("http://127.0.0.1:{port}/#token={token}");
    println!("db-unkernal bridge on {url}");
    println!("Keep this link private: it grants access to databases reachable from this machine.");
    if !args.no_open {
        let _ = open::that(&url);
    }
    axum::serve(listener, router(app))
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
            std::process::exit(0);
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(host: &str, origin: &str, protocol: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(header::HOST, host.parse().unwrap());
        h.insert(header::ORIGIN, origin.parse().unwrap());
        h.insert(header::SEC_WEBSOCKET_PROTOCOL, protocol.parse().unwrap());
        h
    }

    #[test]
    fn checks_host_origin_and_token() {
        let app = App::new(7432, "secret".into(), vec!["https://ui.example".into()]);
        let good = headers("127.0.0.1:7432", "http://127.0.0.1:7432", "dbu.v1, token.secret");
        assert!(app.host_ok(&good) && app.origin_ok(&good) && app.token_ok(&good));
        assert!(app.origin_ok(&headers("localhost:7432", "https://ui.example", "dbu.v1")));
        let bad = headers("evil.example:7432", "https://evil.example", "dbu.v1, token.secre");
        assert!(!app.host_ok(&bad) && !app.origin_ok(&bad) && !app.token_ok(&bad));
        assert!(!app.origin_ok(&HeaderMap::new()));
    }
}
