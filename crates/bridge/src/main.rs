//! Local bridge: serves the UI and forwards bytes between a WebSocket and a TCP target.
//! It never parses database traffic.

use std::net::{Ipv4Addr, SocketAddr};
use std::path::PathBuf;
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
    /// A hosted copy of the UI to pair with, e.g. https://example.com. It is trusted to use
    /// this bridge, and is opened instead of the built-in page.
    #[arg(long)]
    site: Option<String>,
    /// Keep the pairing token between runs, in a file only you can read.
    #[arg(long)]
    remember_token: bool,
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

/// `https://host[:port]`, or `http` on loopback only: the form a browser sends as `Origin`.
fn site_origin(site: &str) -> Option<String> {
    let site = site.trim().trim_end_matches('/');
    let (scheme, host) = site.split_once("://")?;
    let name = host.split(':').next()?;
    let loopback = name == "127.0.0.1" || name == "localhost";
    let valid = !name.is_empty() && host.chars().all(|c| c.is_ascii_alphanumeric() || ".-:".contains(c));
    ((scheme == "https" || scheme == "http" && loopback) && valid).then(|| site.to_string())
}

fn token_file() -> Option<PathBuf> {
    let var = |name: &str| std::env::var_os(name).map(PathBuf::from);
    let base = if cfg!(target_os = "macos") {
        var("HOME")?.join("Library/Application Support")
    } else if cfg!(windows) {
        var("APPDATA")?
    } else {
        var("XDG_CONFIG_HOME").or_else(|| Some(var("HOME")?.join(".config")))?
    };
    Some(base.join("db-unkernal/token"))
}

/// Reads the saved token, creating it on first use.
fn saved_token(path: &std::path::Path) -> std::io::Result<String> {
    if let Ok(text) = std::fs::read_to_string(path) {
        let token = text.trim();
        if token.len() == 48 && token.chars().all(|c| c.is_ascii_hexdigit()) {
            return Ok(token.to_string());
        }
    }
    if let Some(folder) = path.parent() {
        std::fs::create_dir_all(folder)?;
    }
    let _ = std::fs::remove_file(path);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let token = random_token();
    std::io::Write::write_all(&mut options.open(path)?, token.as_bytes())?;
    Ok(token)
}

const HEALTH: &str = concat!("db-unkernal-bridge ", env!("CARGO_PKG_VERSION"));

/// Whether the program holding the port is a bridge, as after opening the app a second time.
async fn bridge_is_running(port: u16) -> bool {
    let ask = async {
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await.ok()?;
        let request = format!("GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
        stream.write_all(request.as_bytes()).await.ok()?;
        let mut reply = String::new();
        stream.read_to_string(&mut reply).await.ok()?;
        Some(reply.contains("db-unkernal-bridge"))
    };
    tokio::time::timeout(Duration::from_secs(2), ask).await.ok().flatten().unwrap_or(false)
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

/// Lets a trusted page see whether the bridge is running. It reveals nothing else.
async fn health(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    if !app.host_ok(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    match header_str(&headers, header::ORIGIN).filter(|_| app.origin_ok(&headers)) {
        Some(origin) => ([(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.to_string())], HEALTH).into_response(),
        None => HEALTH.into_response(),
    }
}

/// Stops the bridge. Protected like the tunnel: the helper app has no window to close.
async fn quit(State(app): State<Arc<App>>, headers: HeaderMap, ws: WebSocketUpgrade) -> Response {
    if !(app.host_ok(&headers) && app.origin_ok(&headers) && app.token_ok(&headers)) {
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.protocols(["dbu.v1"]).on_upgrade(|mut socket| async move {
        let _ = socket.send(Message::Close(None)).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        std::process::exit(0);
    })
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
    Router::new().route("/tunnel", get(tunnel)).route("/health", get(health)).route("/quit", get(quit)).fallback(get(asset)).with_state(app)
}

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let args = Args::parse();
    let invalid = |m: &str| std::io::Error::new(std::io::ErrorKind::InvalidInput, m.to_string());
    let site = match &args.site {
        Some(site) => Some(site_origin(site).ok_or_else(|| invalid("--site must look like https://example.com"))?),
        None => None,
    };
    let token = match args.token.filter(|t| !t.is_empty()) {
        Some(token) => token,
        None if args.remember_token => saved_token(&token_file().ok_or_else(|| invalid("no home folder"))?)?,
        None => random_token(),
    };
    let link = |port: u16| match &site {
        Some(site) => format!("{site}/#token={token}"),
        None => format!("http://127.0.0.1:{port}/#token={token}"),
    };
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, args.port));
    let listener = match tokio::net::TcpListener::bind(address).await {
        Ok(listener) => listener,
        // Opening the app again brings the page back.
        Err(e) if e.kind() == std::io::ErrorKind::AddrInUse && args.remember_token && bridge_is_running(args.port).await => {
            println!("db-unkernal is already running.");
            if !args.no_open {
                let _ = open::that(link(args.port));
            }
            return Ok(());
        }
        Err(e) => return Err(e),
    };
    let port = listener.local_addr()?.port();
    let mut origins = args.allow_origins;
    origins.extend(site.clone());
    let app = Arc::new(App::new(port, token.clone(), origins));
    let url = link(port);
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

    #[test]
    fn site_must_be_a_secure_origin() {
        assert_eq!(site_origin("https://db.example/").as_deref(), Some("https://db.example"));
        assert!(site_origin("http://localhost:8080").is_some());
        for bad in ["http://db.example", "https://db.example/path", "https://a@db.example", "db.example", "https://"] {
            assert!(site_origin(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn token_is_kept_private_and_reused() {
        let folder = std::env::temp_dir().join(format!("dbu-test-{}", random_token()));
        let path = folder.join("token");
        let first = saved_token(&path).unwrap();
        assert_eq!(saved_token(&path).unwrap(), first);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        std::fs::remove_dir_all(folder).unwrap();
    }
}
