//! Relay mode: the bridge on a shared server. Nothing here is on by default.
//!
//! Private (the default): each person has an access token and may only reach listed databases.
//! Public: anyone may connect, but only to database ports on public addresses, with tight limits.

use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use hmac::{Hmac, Mac};
use sha2::Sha256;

use subtle::ConstantTimeEq;

pub const MIN_TOKEN: usize = 32;

/// `host:port`, where the host may start with `*.` to cover its subdomains.
#[derive(Debug, Clone)]
pub struct Target {
    host: String,
    port: u16,
}

fn normal(host: &str) -> String {
    host.trim_end_matches('.').to_ascii_lowercase()
}

impl Target {
    pub fn parse(text: &str) -> Result<Self, String> {
        let bad = || format!("--allow-target must be host:port, not {text:?}");
        let (host, port) = text.trim().rsplit_once(':').ok_or_else(bad)?;
        let host = normal(host.trim_start_matches('[').trim_end_matches(']'));
        let port = port.parse().ok().filter(|&p| p > 0).ok_or_else(bad)?;
        let name = host.strip_prefix("*.").unwrap_or(&host);
        // A bare "*" or "*.com" would allow far more than anyone means to.
        if name.is_empty() || name.contains('*') || (host.starts_with("*.") && !name.contains('.')) {
            return Err(bad());
        }
        Ok(Self { host, port })
    }

    fn covers(&self, host: &str, port: u16) -> bool {
        let host = normal(host);
        self.port == port
            && match self.host.strip_prefix('*') {
                Some(suffix) => host.len() > suffix.len() && host.ends_with(suffix),
                None => host == self.host,
            }
    }
}

/// Addresses no allowlist entry can open: this machine, link-local and cloud metadata services.
fn forbidden(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, ..] = v4.octets();
            v4.is_loopback()
                || v4.is_link_local() // includes 169.254.169.254
                || v4.is_multicast()
                || v4.is_broadcast()
                || a == 0
                || a >= 240
                || v4 == Ipv4Addr::new(100, 100, 100, 200) // Alibaba metadata
                || v4 == Ipv4Addr::new(168, 63, 129, 16) // Azure platform services
        }
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (v6.segments()[0] & 0xffc0) == 0xfe80
                || v6 == Ipv6Addr::new(0xfd00, 0xec2, 0, 0, 0, 0, 0, 0x254) // AWS metadata
        }
    }
}

/// Private networks: reachable only with `--allow-private`.
fn private(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, ..] = v4.octets();
            v4.is_private() || (a == 100 && (64..128).contains(&b)) || (a == 198 && (b == 18 || b == 19))
        }
        IpAddr::V6(v6) => (v6.segments()[0] & 0xfe00) == 0xfc00,
    }
}

/// IPv6 forms that carry an IPv4 address must be judged by that address.
fn unwrap_v4(ip: IpAddr) -> IpAddr {
    let IpAddr::V6(v6) = ip else { return ip };
    let s = v6.segments();
    let from = |hi: u16, lo: u16| IpAddr::V4(Ipv4Addr::from((u32::from(hi) << 16) | u32::from(lo)));
    if let Some(v4) = v6.to_ipv4_mapped() {
        IpAddr::V4(v4)
    } else if s[0] == 0x64 && s[1] == 0xff9b && s[2..6] == [0, 0, 0, 0] {
        from(s[6], s[7]) // NAT64
    } else if s[0] == 0x2002 {
        from(s[1], s[2]) // 6to4
    } else if s[..6] == [0, 0, 0, 0, 0, 0] && !v6.is_loopback() && !v6.is_unspecified() {
        from(s[6], s[7]) // IPv4-compatible
    } else {
        ip
    }
}

pub fn address_allowed(ip: IpAddr, allow_private: bool) -> bool {
    let ip = unwrap_v4(ip);
    !forbidden(ip) && (allow_private || !private(ip))
}

/// PostgreSQL (and its poolers), MySQL, Redis, Cassandra, MongoDB and Qdrant.
pub const DATABASE_PORTS: &[u16] = &[5432, 5433, 6432, 3306, 6379, 6380, 9042, 27017, 6333];

/// How long a public visitor's pass lasts. Some drivers open further connections while in use
/// (Qdrant, and cancelling a query), so it matches the longest a connection may stay open.
const PASS_SECONDS: u64 = 3600;

#[derive(Default)]
struct Usage {
    open: HashMap<String, usize>,
    recent: HashMap<String, VecDeque<Instant>>,
    /// Public mode: which destinations each visitor tried in the last hour.
    targets: HashMap<String, Vec<(String, Instant)>>,
}

enum Access {
    Private { tokens: Vec<(String, String)>, targets: Vec<Target> },
    Public { secret: [u8; 32], ports: Vec<u16>, blocked: Vec<String>, targets_per_hour: usize },
}

pub struct Limits {
    pub per_user: usize,
    pub total: usize,
    pub per_minute: usize,
    pub idle: Duration,
    /// A connection is closed after this long, or after this many bytes.
    pub lifetime: Duration,
    pub bytes: u64,
}

pub struct Relay {
    access: Access,
    allow_private: bool,
    pub limits: Limits,
    usage: Arc<Mutex<Usage>>,
}

/// One open connection; dropping it frees the slot.
pub struct Permit {
    user: String,
    usage: Arc<Mutex<Usage>>,
}

impl Drop for Permit {
    fn drop(&mut self) {
        let mut usage = self.usage.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(n) = usage.open.get_mut(&self.user) {
            *n = n.saturating_sub(1);
        }
    }
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

fn sign(secret: &[u8], visitor: &str, expires: u64) -> Hmac<Sha256> {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret).expect("any key length is valid");
    mac.update(format!("{expires}|{visitor}").as_bytes());
    mac
}

/// What limits are counted against: an IPv4 address, or the /64 an IPv6 user usually holds.
pub fn visitor_key(ip: IpAddr) -> String {
    match unwrap_v4(ip) {
        IpAddr::V4(v4) => v4.to_string(),
        IpAddr::V6(v6) => {
            let s = v6.segments();
            format!("{:x}:{:x}:{:x}:{:x}::/64", s[0], s[1], s[2], s[3])
        }
    }
}

/// `name:token` pairs separated by commas or new lines.
pub fn parse_tokens(text: &str) -> Result<Vec<(String, String)>, String> {
    let mut out: Vec<(String, String)> = Vec::new();
    for entry in text.split([',', '\n']).map(str::trim).filter(|e| !e.is_empty()) {
        let (name, token) = entry.split_once(':').ok_or("each access token must be written name:token")?;
        let name_ok = !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || "._-@".contains(c));
        // The token travels in a WebSocket protocol name, so keep to safe characters.
        let token_ok = token.len() >= MIN_TOKEN && token.chars().all(|c| c.is_ascii_alphanumeric() || "-_".contains(c));
        if !name_ok {
            return Err(format!("invalid user name in access tokens: {name:?}"));
        }
        if !token_ok {
            return Err(format!("the token for {name} must be at least {MIN_TOKEN} letters, digits, - or _"));
        }
        if out.iter().any(|(n, t)| n == name || t == token) {
            return Err(format!("duplicate name or token: {name}"));
        }
        out.push((name.into(), token.into()));
    }
    if out.is_empty() {
        return Err("relay mode needs access tokens in DBU_RELAY_TOKENS (name:token, …)".into());
    }
    Ok(out)
}

impl Relay {
    pub fn new(tokens: Vec<(String, String)>, targets: Vec<Target>, allow_private: bool, limits: Limits) -> Result<Self, String> {
        if targets.is_empty() {
            return Err("relay mode needs at least one --allow-target host:port".into());
        }
        Ok(Self { access: Access::Private { tokens, targets }, allow_private, limits, usage: Arc::default() })
    }

    /// Anyone may use this relay. Private networks are never reachable.
    pub fn public(secret: [u8; 32], extra_ports: &[u16], blocked: &[String], targets_per_hour: usize, limits: Limits) -> Self {
        let mut ports = DATABASE_PORTS.to_vec();
        ports.extend_from_slice(extra_ports);
        let blocked = blocked.iter().map(|h| normal(h)).collect();
        let access = Access::Public { secret, ports, blocked, targets_per_hour };
        Self { access, allow_private: false, limits, usage: Arc::default() }
    }

    pub fn is_public(&self) -> bool {
        matches!(self.access, Access::Public { .. })
    }

    /// Lets the browser tests reach a database on this machine's network. Not in release builds.
    #[cfg(debug_assertions)]
    pub fn allow_private_for_tests(&mut self) {
        self.allow_private = true;
    }

    /// A short-lived pass for a public visitor, tied to their address.
    pub fn pass(&self, visitor: &str) -> Option<String> {
        let Access::Public { secret, .. } = &self.access else { return None };
        let expires = now() + PASS_SECONDS;
        let signature = sign(secret, visitor, expires).finalize().into_bytes();
        Some(format!("p-{expires}-{}", signature.iter().map(|b| format!("{b:02x}")).collect::<String>()))
    }

    pub fn pass_ok(&self, pass: &str, visitor: &str) -> bool {
        let Access::Public { secret, .. } = &self.access else { return false };
        let check = || {
            let (expires, hex) = pass.strip_prefix("p-")?.split_once('-')?;
            let expires: u64 = expires.parse().ok()?;
            if expires < now() || hex.len() != 64 || !hex.is_ascii() {
                return None;
            }
            let bytes = (0..32).map(|i| u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).ok()).collect::<Option<Vec<_>>>()?;
            sign(secret, visitor, expires).verify_slice(&bytes).ok()
        };
        check().is_some()
    }

    /// The user a token belongs to. Every entry is compared, whether or not one matched.
    pub fn user(&self, token: &str) -> Option<&str> {
        let Access::Private { tokens, .. } = &self.access else { return None };
        tokens.iter().fold(None, |found, (name, expected)| {
            if bool::from(expected.as_bytes().ct_eq(token.as_bytes())) {
                Some(name.as_str())
            } else {
                found
            }
        })
    }

    /// Reserves a connection slot, counting this attempt against the rate limit.
    pub fn admit(&self, user: &str) -> Result<Permit, &'static str> {
        let mut usage = self.usage.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        // Forget visitors who have gone, so the tables cannot grow without end.
        if usage.recent.len() > 10_000 {
            let Usage { open, recent, targets } = &mut *usage;
            open.retain(|_, n| *n > 0);
            recent.retain(|_, times| times.back().is_some_and(|t| now.duration_since(*t) < Duration::from_secs(60)));
            targets.retain(|_, seen| seen.iter().any(|(_, t)| now.duration_since(*t) < Duration::from_secs(3600)));
        }
        let recent = usage.recent.entry(user.into()).or_default();
        while recent.front().is_some_and(|t| now.duration_since(*t) >= Duration::from_secs(60)) {
            recent.pop_front();
        }
        if recent.len() >= self.limits.per_minute {
            return Err("too many connection attempts; wait a minute");
        }
        recent.push_back(now);
        if usage.open.values().sum::<usize>() >= self.limits.total {
            return Err("the relay is full; try again later");
        }
        let open = usage.open.entry(user.into()).or_default();
        if *open >= self.limits.per_user {
            return Err("you have too many open connections");
        }
        *open += 1;
        Ok(Permit { user: user.into(), usage: self.usage.clone() })
    }

    /// Public mode limits how many different destinations a visitor can try, to blunt scanning.
    pub fn note_target(&self, visitor: &str, host: &str, port: u16) -> Result<(), &'static str> {
        let Access::Public { targets_per_hour, .. } = &self.access else { return Ok(()) };
        let mut usage = self.usage.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        let seen = usage.targets.entry(visitor.into()).or_default();
        seen.retain(|(_, t)| now.duration_since(*t) < Duration::from_secs(3600));
        let target = format!("{}:{port}", normal(host));
        if !seen.iter().any(|(known, _)| *known == target) {
            if seen.len() >= *targets_per_hour {
                return Err("too many different databases this hour; try again later");
            }
            seen.push((target, now));
        }
        Ok(())
    }

    /// Checks the allowlist, resolves the name once and returns only addresses that may be used.
    /// The caller connects to these, so a second DNS answer cannot change the destination.
    pub async fn resolve(&self, host: &str, port: u16) -> Result<Vec<SocketAddr>, &'static str> {
        match &self.access {
            Access::Private { targets, .. } => {
                if !targets.iter().any(|t| t.covers(host, port)) {
                    return Err("this relay does not allow that database");
                }
            }
            Access::Public { ports, blocked, .. } => {
                if !ports.contains(&port) {
                    return Err("only common database ports are allowed here");
                }
                if blocked.contains(&normal(host)) {
                    return Err("this relay does not allow that database");
                }
            }
        }
        let found = tokio::net::lookup_host((host, port)).await.map_err(|_| "cannot resolve that host")?;
        let allowed: Vec<_> = found.filter(|a| address_allowed(a.ip(), self.allow_private)).collect();
        if allowed.is_empty() {
            return Err("that host resolves to an address this relay blocks");
        }
        Ok(allowed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(text: &str) -> IpAddr {
        text.parse().unwrap()
    }

    #[test]
    fn blocks_sensitive_addresses() {
        for bad in [
            "127.0.0.1", "0.0.0.0", "169.254.169.254", "168.63.129.16", "100.100.100.200", "224.0.0.1", "255.255.255.255",
            "::1", "::", "fe80::1", "fd00:ec2::254", "::ffff:127.0.0.1", "::ffff:169.254.169.254", "64:ff9b::7f00:1",
            "2002:7f00:1::", "::7f00:1",
        ] {
            assert!(!address_allowed(ip(bad), true), "{bad} must never be reachable");
        }
        for inside in ["10.0.0.5", "172.16.1.1", "192.168.1.1", "100.64.0.1", "fc00::1", "::ffff:10.0.0.1"] {
            assert!(!address_allowed(ip(inside), false), "{inside}");
            assert!(address_allowed(ip(inside), true), "{inside}");
        }
        for public in ["8.8.8.8", "20.50.1.1", "2606:4700::1"] {
            assert!(address_allowed(ip(public), false), "{public}");
        }
    }

    #[test]
    fn allowlist_is_exact_or_subdomain() {
        let exact = Target::parse("DB.example.com:5432").unwrap();
        assert!(exact.covers("db.example.com.", 5432));
        assert!(!exact.covers("db.example.com", 22));
        assert!(!exact.covers("evil-db.example.com", 5432));
        let wild = Target::parse("*.postgres.database.azure.com:5432").unwrap();
        assert!(wild.covers("mine.postgres.database.azure.com", 5432));
        assert!(!wild.covers("postgres.database.azure.com", 5432));
        assert!(!wild.covers("evilpostgres.database.azure.com.attacker.net", 5432));
        for bad in ["*:5432", "*.com:5432", "db.example.com", "db:0", "a*b.com:1"] {
            assert!(Target::parse(bad).is_err(), "{bad}");
        }
    }

    fn limits() -> Limits {
        Limits { per_user: 5, total: 50, per_minute: 20, idle: Duration::from_secs(1), lifetime: Duration::from_secs(60), bytes: 1000 }
    }

    #[test]
    fn public_passes_are_bound_to_the_visitor() {
        let relay = Relay::public([7; 32], &[], &[], 2, limits());
        let pass = relay.pass("1.2.3.4").unwrap();
        assert!(relay.pass_ok(&pass, "1.2.3.4"));
        assert!(!relay.pass_ok(&pass, "5.6.7.8"));
        assert!(!Relay::public([8; 32], &[], &[], 2, limits()).pass_ok(&pass, "1.2.3.4"));
        for bad in ["", "p-", "p-1-00", "p-9999999999-zz", &pass[..pass.len() - 1]] {
            assert!(!relay.pass_ok(bad, "1.2.3.4"), "{bad}");
        }
        assert_eq!(relay.user(&pass), None);
        assert_eq!(visitor_key(ip("2001:db8:1:2:3:4:5:6")), visitor_key(ip("2001:db8:1:2::9")));
        assert_eq!(visitor_key(ip("::ffff:1.2.3.4")), "1.2.3.4");

        assert!(relay.note_target("v", "a", 5432).is_ok());
        assert!(relay.note_target("v", "b", 5432).is_ok());
        assert!(relay.note_target("v", "A.", 5432).is_ok(), "the same database again");
        assert!(relay.note_target("v", "c", 5432).is_err());
        assert!(relay.note_target("w", "c", 5432).is_ok());
    }

    #[tokio::test]
    async fn public_mode_allows_only_database_ports_on_public_addresses() {
        let relay = Relay::public([7; 32], &[], &["Blocked.example".into()], 5, limits());
        assert!(relay.resolve("8.8.8.8", 5432).await.is_ok());
        for (host, port) in [("8.8.8.8", 22), ("8.8.8.8", 25), ("8.8.8.8", 80), ("127.0.0.1", 5432), ("10.0.0.1", 5432),
            ("169.254.169.254", 5432), ("localhost", 6379), ("blocked.example", 5432)] {
            assert!(relay.resolve(host, port).await.is_err(), "{host}:{port}");
        }
    }

    #[test]
    fn tokens_and_limits() {
        let long = "a".repeat(40);
        let other = "b".repeat(40);
        assert!(parse_tokens("sam:short").is_err());
        assert!(parse_tokens("").is_err());
        assert!(parse_tokens(&format!("sam:{long},kim:{long}")).is_err());
        let tokens = parse_tokens(&format!("sam:{long}\nkim:{other}")).unwrap();
        let limits = Limits { per_user: 2, total: 3, per_minute: 5, idle: Duration::from_secs(1), lifetime: Duration::from_secs(60), bytes: 1000 };
        let relay = Relay::new(tokens, vec![Target::parse("db:1").unwrap()], false, limits).unwrap();
        assert_eq!(relay.user(&other), Some("kim"));
        assert_eq!(relay.user(&long[1..]), None);

        let first = relay.admit("sam").unwrap();
        let _second = relay.admit("sam").unwrap();
        assert!(relay.admit("sam").is_err(), "per user");
        let _third = relay.admit("kim").unwrap();
        assert!(relay.admit("kim").is_err(), "total");
        drop(first);
        let fourth = relay.admit("sam").unwrap();
        drop(fourth);
        drop(relay.admit("sam").unwrap()); // the fifth attempt this minute
        assert!(relay.admit("sam").is_err(), "attempts per minute");
    }
}
