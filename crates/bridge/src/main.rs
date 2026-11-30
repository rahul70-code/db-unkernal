//! The bridge: serves the UI and forwards bytes between a WebSocket and a TCP target.
//! It never parses database traffic. It runs locally by default, or as a shared relay.

mod relay;

use std::net::{Ipv4Addr, SocketAddr, ToSocketAddrs};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Query, State};
use axum::http::{header, HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use clap::Parser;
use relay::Relay;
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
    /// Print a new access token for relay mode, then exit.
    #[arg(long)]
    new_token: bool,

    /// Run as a shared relay. Needs access tokens in DBU_RELAY_TOKENS ("name:token,…").
    #[arg(long, requires = "public_url")]
    relay: bool,
    /// Relay: the address users type, e.g. https://db.example.com
    #[arg(long, requires = "relay")]
    public_url: Option<String>,
    /// Relay: where to listen.
    #[arg(long, requires = "relay", default_value = "127.0.0.1:8080")]
    listen: String,
    /// Relay: let ANYONE connect, with no token. Only database ports on public addresses, with
    /// limits per visitor. You are responsible for what passes through.
    #[arg(long, requires = "relay", conflicts_with_all = ["allow_private", "allow_targets"])]
    public: bool,
    /// Public relay: another port visitors may reach. Repeatable.
    #[arg(long = "allow-port", requires = "public")]
    allow_ports: Vec<u16>,
    /// Public relay: a host name to refuse. Repeatable.
    #[arg(long = "block-host", requires = "public")]
    block_hosts: Vec<String>,
    /// Public relay: different databases one visitor may try per hour.
    #[arg(long, requires = "public", default_value_t = 5)]
    max_databases_per_hour: usize,
    /// Public relay, test builds only.
    #[cfg(debug_assertions)]
    #[arg(long, requires = "public", hide = true)]
    test_allow_private: bool,
    /// Relay: a database users may reach, as host:port or *.domain:port. Repeatable.
    #[arg(long = "allow-target", requires = "relay", env = "DBU_ALLOW_TARGETS", value_delimiter = ',')]
    allow_targets: Vec<String>,
    /// Relay: allow listed databases that are on private networks.
    #[arg(long, requires = "relay")]
    allow_private: bool,
    /// Relay: confirm that an HTTPS proxy is in front. Required to listen beyond this machine.
    #[arg(long, requires = "relay")]
    behind_tls_proxy: bool,
    #[arg(long, requires = "relay")]
    max_per_user: Option<usize>,
    #[arg(long, requires = "relay", default_value_t = 200)]
    max_connections: usize,
    #[arg(long, requires = "relay")]
    max_per_minute: Option<usize>,
    /// Relay: close a connection after this long with no traffic.
    #[arg(long, requires = "relay")]
    idle_minutes: Option<u64>,
}

struct App {
    token: String,
    hosts: Vec<String>,
    origins: Vec<String>,
    relay: Option<Relay>,
    /// Whether the visitor address comes from the HTTPS proxy.
    proxied: bool,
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
const RELAY_HEALTH: &str = concat!("db-unkernal-relay ", env!("CARGO_PKG_VERSION"));

#[derive(Debug, PartialEq)]
enum Running {
    /// A bridge that accepts this token.
    Ours,
    /// A bridge started with a different token.
    Another,
    No,
}

/// What holds the port, as after opening the app a second time.
async fn running_bridge(port: u16, token: &str) -> Running {
    let ask = async {
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await.ok()?;
        let request = format!(
            "GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(request.as_bytes()).await.ok()?;
        let mut reply = String::new();
        stream.read_to_string(&mut reply).await.ok()?;
        Some(reply)
    };
    match tokio::time::timeout(Duration::from_secs(2), ask).await.ok().flatten() {
        Some(r) if r.starts_with("HTTP/1.1 200") && r.contains("db-unkernal-bridge") => Running::Ours,
        Some(r) if r.starts_with("HTTP/1.1 401") && r.contains("db-unkernal-bridge") => Running::Another,
        _ => Running::No,
    }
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
        Self { token, hosts, origins, relay: None, proxied: false }
    }

    /// Rejects DNS rebinding: the request must name the loopback address.
    fn host_ok(&self, headers: &HeaderMap) -> bool {
        header_str(headers, header::HOST).is_some_and(|h| self.hosts.iter().any(|a| a == h))
    }

    /// Rejects other websites. A missing Origin is rejected too.
    fn origin_ok(&self, headers: &HeaderMap) -> bool {
        header_str(headers, header::ORIGIN).is_some_and(|o| self.origins.iter().any(|a| a == o))
    }

    /// The visitor's address, for limits. Behind a proxy it is the last forwarded entry, the
    /// one the proxy itself added; earlier entries are whatever the client claimed.
    fn visitor(&self, headers: &HeaderMap, peer: SocketAddr) -> String {
        let forwarded = || {
            headers.get_all("x-forwarded-for").iter().next_back()?.to_str().ok()?.rsplit(',').next()?.trim().parse().ok()
        };
        let ip = if self.proxied { forwarded().unwrap_or(peer.ip()) } else { peer.ip() };
        relay::visitor_key(ip)
    }

    fn pass_from<'a>(&self, headers: &'a HeaderMap) -> Option<&'a str> {
        header_str(headers, header::SEC_WEBSOCKET_PROTOCOL)?.split(',').find_map(|p| p.trim().strip_prefix("token."))
    }

    /// Who is asking: a relay user, or "local" for the one local token.
    fn user<'a>(&'a self, token: &str) -> Option<&'a str> {
        match &self.relay {
            Some(relay) => relay.user(token),
            None => bool::from(token.as_bytes().ct_eq(self.token.as_bytes())).then_some("local"),
        }
    }

    fn protocol_user(&self, headers: &HeaderMap) -> Option<&str> {
        header_str(headers, header::SEC_WEBSOCKET_PROTOCOL)?
            .split(',')
            .filter_map(|p| p.trim().strip_prefix("token."))
            .find_map(|t| self.user(t))
    }

    fn token_ok(&self, headers: &HeaderMap) -> bool {
        self.protocol_user(headers).is_some()
    }
}

fn header_str(headers: &HeaderMap, name: header::HeaderName) -> Option<&str> {
    headers.get(name)?.to_str().ok()
}

async fn tunnel(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(target): Query<Target>,
    ws: WebSocketUpgrade,
) -> Response {
    let user = match &app.relay {
        // Public visitors are known by address; the pass shows they came through the website.
        Some(relay) if relay.is_public() => {
            let visitor = app.visitor(&headers, peer);
            app.pass_from(&headers).filter(|pass| relay.pass_ok(pass, &visitor)).map(|_| visitor)
        }
        _ => app.protocol_user(&headers).map(str::to_string),
    };
    let Some(user) = user.filter(|_| app.host_ok(&headers) && app.origin_ok(&headers)) else {
        return StatusCode::FORBIDDEN.into_response();
    };
    ws.max_message_size(16 * 1024 * 1024)
        .protocols(["dbu.v1"])
        .on_upgrade(move |socket| async move {
            match app.relay.as_ref() {
                Some(relay) => relayed(socket, relay, &user, target).await,
                None => forward(socket, target).await,
            }
        })
}

/// A relay connection: limits and the allowlist first, then logged byte forwarding.
async fn relayed(socket: WebSocket, relay: &Relay, user: &str, target: Target) {
    // Host names come from users; keep them from forging log lines.
    let name = format!("{}:{}", target.host.escape_default(), target.port);
    let _permit = match relay.admit(user) {
        Ok(permit) => permit,
        Err(reason) => {
            println!("denied user={user} target={name} reason={reason:?}");
            return fail(socket, reason.into()).await;
        }
    };
    if let Err(reason) = relay.note_target(user, &target.host, target.port) {
        println!("denied user={user} target={name} reason={reason:?}");
        return fail(socket, reason.into()).await;
    }
    let addresses = match relay.resolve(&target.host, target.port).await {
        Ok(addresses) => addresses,
        Err(reason) => {
            println!("denied user={user} target={name} reason={reason:?}");
            return fail(socket, reason.into()).await;
        }
    };
    // The same vague failure for every cause, so the relay cannot be used to probe a network.
    let connect = tokio::time::timeout(Duration::from_secs(10), TcpStream::connect(&addresses[..])).await;
    let Ok(Ok(tcp)) = connect else {
        println!("failed user={user} target={name}");
        return fail(socket, format!("cannot reach {}:{}", target.host, target.port)).await;
    };
    println!("open user={user} target={name} address={:?}", tcp.peer_addr().ok());
    let started = std::time::Instant::now();
    let limits = &relay.limits;
    let (up, down) = pump(socket, tcp, Some((limits.idle, limits.lifetime, limits.bytes))).await;
    println!("closed user={user} target={name} seconds={} sent={up} received={down}", started.elapsed().as_secs());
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

async fn forward(socket: WebSocket, target: Target) {
    let address = (target.host.as_str(), target.port);
    let tcp = match tokio::time::timeout(Duration::from_secs(10), TcpStream::connect(address)).await {
        Ok(Ok(tcp)) => tcp,
        Ok(Err(e)) => return fail(socket, format!("cannot reach {}:{}: {e}", target.host, target.port)).await,
        Err(_) => return fail(socket, format!("timed out reaching {}:{}", target.host, target.port)).await,
    };
    pump(socket, tcp, None).await;
}

/// Copies bytes until either side closes, returning (to the database, from the database).
async fn pump(mut socket: WebSocket, tcp: TcpStream, limits: Option<(Duration, Duration, u64)>) -> (u64, u64) {
    let (mut up, mut down) = (0u64, 0u64);
    if socket.send(Message::Text("ok".into())).await.is_err() {
        return (up, down);
    }
    let (mut read, mut write) = tcp.into_split();
    let mut buf = vec![0u8; 64 * 1024];
    let forever = Duration::from_secs(365 * 24 * 3600);
    let (limit, lifetime, cap) = limits.unwrap_or((forever, forever, u64::MAX));
    let deadline = tokio::time::Instant::now() + lifetime;
    // One task owns the socket; each direction applies backpressure to the other side.
    while up.saturating_add(down) < cap {
        tokio::select! {
            _ = tokio::time::sleep_until(deadline) => break,
            message = socket.recv() => match message {
                Some(Ok(Message::Binary(data))) => {
                    // A stalled peer must not hold a slot for ever.
                    if !matches!(tokio::time::timeout(limit, write.write_all(&data)).await, Ok(Ok(()))) { break }
                    up += data.len() as u64;
                }
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                _ => break,
            },
            n = read.read(&mut buf) => match n {
                Ok(n) if n > 0 => {
                    let send = socket.send(Message::Binary(buf[..n].to_vec().into()));
                    if !matches!(tokio::time::timeout(limit, send).await, Ok(Ok(()))) { break }
                    down += n as u64;
                }
                _ => break,
            },
            // Re-created on every turn, so any traffic restarts the clock.
            _ = tokio::time::sleep(limit) => break,
        }
    }
    let _ = socket.send(Message::Close(None)).await;
    (up, down)
}

fn content_type(path: &str) -> String {
    let kind = mime_guess::from_path(path).first_or_octet_stream().to_string();
    // Without this, browsers may guess an encoding for the license notices.
    if kind == "text/plain" { format!("{kind}; charset=utf-8") } else { kind }
}

/// Tells the UI that it was served by a relay.
fn mark_relay(page: &[u8], public: bool) -> Vec<u8> {
    let kind = if public { "public" } else { "private" };
    String::from_utf8_lossy(page).replacen("<head>", &format!("<head><meta name=\"dbu-relay\" content=\"{kind}\">"), 1).into_bytes()
}

/// Lets a trusted page see whether the bridge is running. It reveals nothing else.
async fn health(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    if !app.host_ok(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if app.relay.is_some() {
        // With an Authorization header this checks a token, for the sign-in screen.
        let given = header_str(&headers, header::AUTHORIZATION).and_then(|v| v.strip_prefix("Bearer "));
        return match given {
            Some(token) if app.user(token).is_none() => StatusCode::UNAUTHORIZED.into_response(),
            _ => RELAY_HEALTH.into_response(),
        };
    }
    // A caller that offers a token learns whether this bridge uses it.
    if let Some(given) = header_str(&headers, header::AUTHORIZATION).and_then(|v| v.strip_prefix("Bearer ")) {
        if app.user(given).is_none() {
            return (StatusCode::UNAUTHORIZED, HEALTH).into_response();
        }
    }
    match header_str(&headers, header::ORIGIN).filter(|_| app.origin_ok(&headers)) {
        Some(origin) => ([(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.to_string())], HEALTH).into_response(),
        None => HEALTH.into_response(),
    }
}

/// Stops the bridge. Protected like the tunnel: the helper app has no window to close.
/// Public relay only: hands the website a short-lived pass.
async fn pass(State(app): State<Arc<App>>, ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap) -> Response {
    // Browsers say where a request came from; refuse the ones sent by other websites.
    let cross_site = header_str(&headers, header::HeaderName::from_static("sec-fetch-site")).is_some_and(|s| s != "same-origin");
    let origin_wrong = headers.contains_key(header::ORIGIN) && !app.origin_ok(&headers);
    let pass = app.relay.as_ref().and_then(|relay| relay.pass(&app.visitor(&headers, peer)));
    match pass {
        Some(pass) if app.host_ok(&headers) && !cross_site && !origin_wrong => {
            ([(header::CACHE_CONTROL, "no-store")], pass).into_response()
        }
        _ => StatusCode::FORBIDDEN.into_response(),
    }
}

async fn quit(State(app): State<Arc<App>>, headers: HeaderMap, ws: WebSocketUpgrade) -> Response {
    // A relay is stopped by whoever runs it, never from a browser.
    if app.relay.is_some() || !(app.host_ok(&headers) && app.origin_ok(&headers) && app.token_ok(&headers)) {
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
                (header::CONTENT_TYPE, content_type(path)),
                (header::CONTENT_SECURITY_POLICY, CSP.to_string()),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
                (header::REFERRER_POLICY, "no-referrer".to_string()),
                (header::CACHE_CONTROL, "no-cache".to_string()),
            ],
            match &app.relay { Some(relay) if path == "index.html" => mark_relay(&file.data, relay.is_public()).into(), _ => file.data },
        )
            .into_response(),
        None => (StatusCode::NOT_FOUND, "not found (has the UI been built? see README)").into_response(),
    }
}

/// The app for a relay: only the public address is accepted as Host and Origin.
fn relay_app(public_url: &str, relay: Relay, proxied: bool) -> Result<App, String> {
    let origin = site_origin(public_url).ok_or("--public-url must look like https://db.example.com")?;
    let host = origin.split_once("://").map(|(_, h)| h.to_string()).unwrap_or_default();
    Ok(App { token: String::new(), hosts: vec![host], origins: vec![origin], relay: Some(relay), proxied })
}

async fn serve_relay(args: Args) -> Result<(), String> {
    let address = args
        .listen
        .to_socket_addrs()
        .map_err(|e| format!("--listen: {e}"))?
        .next()
        .ok_or("--listen: no address")?;
    if !address.ip().is_loopback() && !args.behind_tls_proxy {
        return Err("to listen beyond this machine, put an HTTPS proxy in front and add --behind-tls-proxy".into());
    }
    // A public relay is used by strangers, so its defaults are tighter.
    let public = args.public;
    let limits = relay::Limits {
        per_user: args.max_per_user.unwrap_or(if public { 5 } else { 20 }),
        total: args.max_connections,
        per_minute: args.max_per_minute.unwrap_or(if public { 20 } else { 60 }),
        idle: Duration::from_secs(args.idle_minutes.unwrap_or(if public { 10 } else { 30 }).max(1) * 60),
        lifetime: Duration::from_secs(if public { 3600 } else { 24 * 3600 }),
        bytes: if public { 200 * 1024 * 1024 } else { u64::MAX },
    };
    let (relay, summary) = if public {
        let mut secret = [0u8; 32];
        getrandom::fill(&mut secret).map_err(|e| e.to_string())?;
        #[allow(unused_mut)]
        let mut relay = Relay::public(secret, &args.allow_ports, &args.block_hosts, args.max_databases_per_hour, limits);
        #[cfg(debug_assertions)]
        if args.test_allow_private {
            relay.allow_private_for_tests();
        }
        let summary = format!("PUBLIC: anyone may connect. Ports {:?} plus {:?}", relay::DATABASE_PORTS, args.allow_ports);
        (relay, summary)
    } else {
        let tokens = relay::parse_tokens(&std::env::var("DBU_RELAY_TOKENS").unwrap_or_default())?;
        let targets = args.allow_targets.iter().map(|t| relay::Target::parse(t)).collect::<Result<Vec<_>, _>>()?;
        let summary = format!("users={} allowed={:?} private_networks={}", tokens.len(), args.allow_targets, args.allow_private);
        (Relay::new(tokens, targets, args.allow_private, limits)?, summary)
    };
    let public_url = args.public_url.unwrap_or_default();
    let app = Arc::new(relay_app(&public_url, relay, args.behind_tls_proxy)?);
    let listener = tokio::net::TcpListener::bind(address).await.map_err(|e| e.to_string())?;
    println!("db-unkernal relay for {public_url}, listening on {address}");
    println!("{summary}");
    axum::serve(listener, router(app).into_make_service_with_connect_info::<SocketAddr>())
        .with_graceful_shutdown(shutdown())
        .await
        .map_err(|e| e.to_string())
}

/// Ctrl+C, or SIGTERM from a container runtime.
async fn shutdown() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        if let Ok(mut term) = signal(SignalKind::terminate()) {
            tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = term.recv() => {} }
            std::process::exit(0);
        }
    }
    let _ = tokio::signal::ctrl_c().await;
    std::process::exit(0);
}

fn router(app: Arc<App>) -> Router {
    Router::new().route("/tunnel", get(tunnel)).route("/health", get(health)).route("/quit", get(quit)).route("/pass", get(pass)).fallback(get(asset)).with_state(app)
}

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let args = Args::parse();
    let invalid = |m: &str| std::io::Error::new(std::io::ErrorKind::InvalidInput, m.to_string());
    if args.new_token {
        println!("{}", random_token());
        return Ok(());
    }
    if args.relay {
        return serve_relay(args).await.map_err(|m| invalid(&m));
    }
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
        Err(e) if e.kind() == std::io::ErrorKind::AddrInUse && args.remember_token => {
            match running_bridge(args.port, &token).await {
                Running::Ours => {
                    println!("db-unkernal is already running.");
                    if !args.no_open {
                        let _ = open::that(link(args.port));
                    }
                    return Ok(());
                }
                Running::Another => {
                    return Err(invalid(
                        "another db-unkernal with a different token is using this port: stop it, or pass --port",
                    ))
                }
                Running::No => return Err(e),
            }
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
    axum::serve(listener, router(app).into_make_service_with_connect_info::<SocketAddr>())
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

    #[tokio::test]
    async fn only_a_bridge_with_our_token_is_reused() {
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = Arc::new(App::new(port, "right".into(), vec![]));
        let service = router(app).into_make_service_with_connect_info::<SocketAddr>();
        let server = tokio::spawn(async move { axum::serve(listener, service).await });
        assert_eq!(running_bridge(port, "right").await, Running::Ours);
        assert_eq!(running_bridge(port, "wrong").await, Running::Another);
        server.abort();
        let _ = server.await;
        assert_eq!(running_bridge(port, "right").await, Running::No);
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
