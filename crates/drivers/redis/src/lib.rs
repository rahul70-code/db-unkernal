//! Redis over RESP2. Input is one command per line, written as in `redis-cli`.

use std::future::Future;
use std::pin::Pin;

use dbu_core::{emit_table, Driver, Emit, Field, Options, Result};
use dbu_transport::{AsyncReadExt, AsyncWriteExt, Stream};
use futures_util::lock::Mutex;

const MAX_BULK: i64 = 64 * 1024 * 1024;
const SCAN_KEYS: usize = 500;

#[derive(Debug)]
pub enum Reply {
    Nil,
    Text(String),
    Int(i64),
    Error(String),
    Array(Vec<Reply>),
}

struct Wire {
    stream: Stream,
    buffer: Vec<u8>,
    start: usize,
    /// A failure half way through a reply leaves the stream unusable.
    broken: bool,
}

impl Wire {
    async fn fill(&mut self) -> Result<()> {
        if self.start > 0 {
            self.buffer.drain(..self.start);
            self.start = 0;
        }
        let mut chunk = [0u8; 16 * 1024];
        let n = self.stream.read(&mut chunk).await.map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("the server closed the connection".into());
        }
        self.buffer.extend_from_slice(&chunk[..n]);
        Ok(())
    }

    async fn line(&mut self) -> Result<String> {
        loop {
            if let Some(end) = self.buffer[self.start..].windows(2).position(|w| w == b"\r\n") {
                let line = String::from_utf8_lossy(&self.buffer[self.start..self.start + end]).into_owned();
                self.start += end + 2;
                return Ok(line);
            }
            self.fill().await?;
        }
    }

    async fn exact(&mut self, n: usize) -> Result<Vec<u8>> {
        while self.buffer.len() - self.start < n {
            self.fill().await?;
        }
        let bytes = self.buffer[self.start..self.start + n].to_vec();
        self.start += n;
        Ok(bytes)
    }

    fn reply(&mut self, depth: usize) -> Pin<Box<dyn Future<Output = Result<Reply>> + '_>> {
        Box::pin(async move {
            let line = self.line().await?;
            let (kind, rest) = line.split_at(line.len().min(1));
            let number = || rest.parse::<i64>().map_err(|_| "not a Redis server (unreadable reply)".to_string());
            Ok(match kind {
                "+" => Reply::Text(rest.into()),
                "-" => Reply::Error(rest.into()),
                ":" => Reply::Int(number()?),
                "$" => match number()? {
                    -1 => Reply::Nil,
                    n if (0..=MAX_BULK).contains(&n) => {
                        let bytes = self.exact(n as usize + 2).await?;
                        Reply::Text(printable(&bytes[..n as usize]))
                    }
                    n => return Err(format!("value of {n} bytes is too large to show")),
                },
                "*" => match number()? {
                    -1 => Reply::Nil,
                    n if n >= 0 && depth < 16 => {
                        let mut items = Vec::new();
                        for _ in 0..n {
                            items.push(self.reply(depth + 1).await?);
                        }
                        Reply::Array(items)
                    }
                    _ => return Err("reply is nested too deeply".into()),
                },
                _ => return Err("not a Redis server (unreadable reply)".into()),
            })
        })
    }

    /// Sends the commands together and reads one reply for each.
    async fn run(&mut self, commands: &[Vec<String>]) -> Result<Vec<Reply>> {
        if self.broken {
            return Err("this connection failed earlier; disconnect and connect again".into());
        }
        self.broken = true;
        let mut out = Vec::new();
        for command in commands {
            out.extend_from_slice(format!("*{}\r\n", command.len()).as_bytes());
            for arg in command {
                out.extend_from_slice(format!("${}\r\n", arg.len()).as_bytes());
                out.extend_from_slice(arg.as_bytes());
                out.extend_from_slice(b"\r\n");
            }
        }
        self.stream.write_all(&out).await.map_err(|e| e.to_string())?;
        self.stream.flush().await.map_err(|e| e.to_string())?;
        let mut replies = Vec::new();
        for _ in commands {
            replies.push(self.reply(0).await?);
        }
        self.broken = false;
        Ok(replies)
    }
}

fn printable(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(text) => text.into(),
        Err(_) => bytes.iter().map(|b| format!("\\x{b:02x}")).collect(),
    }
}

/// Splits a line into arguments, honouring single and double quotes.
pub fn split(line: &str) -> Result<Vec<String>> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut quote = None;
    let mut started = false;
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        match (quote, c) {
            (Some(q), c) if c == q => quote = None,
            (Some('"'), '\\') => match chars.next() {
                Some('n') => current.push('\n'),
                Some('t') => current.push('\t'),
                Some(other) => current.push(other),
                None => break,
            },
            (Some(_), c) => current.push(c),
            (None, '"' | '\'') => (quote, started) = (Some(c), true),
            (None, c) if c.is_whitespace() => {
                if started {
                    args.push(std::mem::take(&mut current));
                    started = false;
                }
            }
            (None, c) => {
                current.push(c);
                started = true;
            }
        }
    }
    if quote.is_some() {
        return Err("unterminated quote".into());
    }
    if started {
        args.push(current);
    }
    Ok(args)
}

const READS: &str = " bitcount bitpos dbsize dump echo exists expiretime geodist geohash geopos geosearch get getbit getrange \
hexists hget hgetall hkeys hlen hmget hrandfield hscan hstrlen hvals info keys lindex llen lpos lrange mget memory object \
pfcount ping pttl randomkey scan scard sdiff sinter sismember smembers smismember srandmember sscan strlen substr sunion \
time ttl type xinfo xlen xrange xrevrange zcard zcount zlexcount zmscore zrandmember zrange zrangebylex zrangebyscore zrank \
zrevrange zrevrangebyscore zrevrank zscan zscore ";

/// Commands that never return, or push replies out of step, would wedge the connection.
const REFUSED: &str = " subscribe psubscribe ssubscribe monitor sync psync blpop brpop blmove brpoplpush bzpopmin bzpopmax blmpop bzmpop wait hello ";

fn check(command: &[String], read_only: bool) -> Result<()> {
    let name = format!(" {} ", command[0].to_lowercase());
    if REFUSED.contains(&name) {
        return Err(format!("{} is not supported here", command[0].to_uppercase()));
    }
    let blocking_read = name.starts_with(" xread") && command.iter().any(|a| a.eq_ignore_ascii_case("block"));
    if blocking_read {
        return Err("blocking reads are not supported here".into());
    }
    let memory_write = name == " memory " && command.get(1).is_some_and(|a| a.eq_ignore_ascii_case("purge"));
    if read_only && (!READS.contains(&name) && name != " xread " || memory_write) {
        return Err(format!("read-only session: {} is not an allowed read command", command[0].to_uppercase()));
    }
    Ok(())
}

fn rows(reply: Reply, prefix: &str, out: &mut Vec<Vec<Option<String>>>) {
    match reply {
        Reply::Nil => out.push(vec![Some(prefix.into()), None]),
        Reply::Text(t) => out.push(vec![Some(prefix.into()), Some(t)]),
        Reply::Int(i) => out.push(vec![Some(prefix.into()), Some(i.to_string())]),
        Reply::Error(e) => out.push(vec![Some(prefix.into()), Some(format!("(error) {e}"))]),
        Reply::Array(items) if items.is_empty() => out.push(vec![Some(prefix.into()), Some("(empty)".into())]),
        Reply::Array(items) => {
            for (i, item) in items.into_iter().enumerate() {
                let path = if prefix.is_empty() { format!("{}", i + 1) } else { format!("{prefix}.{}", i + 1) };
                rows(item, &path, out);
            }
        }
    }
}

pub struct Redis {
    wire: Mutex<Wire>,
    read_only: bool,
}

impl Redis {
    pub async fn connect(o: Options) -> Result<Self> {
        let stream = Stream::open(&o).await?;
        let mut wire = Wire { stream, buffer: Vec::new(), start: 0, broken: false };
        let mut setup: Vec<Vec<String>> = Vec::new();
        if !o.password.is_empty() {
            let mut auth = vec!["AUTH".to_string()];
            if !o.user.is_empty() {
                auth.push(o.user.clone());
            }
            auth.push(o.password.clone());
            setup.push(auth);
        }
        if !o.database.is_empty() && o.database != "0" {
            setup.push(vec!["SELECT".into(), o.database.clone()]);
        }
        setup.push(vec!["PING".into()]);
        for reply in wire.run(&setup).await? {
            if let Reply::Error(e) = reply {
                return Err(e);
            }
        }
        Ok(Self { wire: Mutex::new(wire), read_only: o.read_only })
    }
}

impl Driver for Redis {
    async fn query(&self, text: &str, limit: usize, emit: Emit<'_>) -> Result<()> {
        let mut commands = Vec::new();
        for line in text.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with('#')) {
            let command = split(line)?;
            if !command.is_empty() {
                check(&command, self.read_only)?;
                commands.push(command);
            }
        }
        let mut wire = self.wire.lock().await;
        // One at a time, so a failing command stops the ones after it.
        for command in commands {
            let reply = wire.run(std::slice::from_ref(&command)).await?.remove(0);
            match reply {
                Reply::Error(e) => return Err(e),
                Reply::Array(items) => {
                    let mut out = Vec::new();
                    rows(Reply::Array(items), "", &mut out);
                    emit_table(&["#", "value"], out, limit, emit);
                }
                other => {
                    let mut out = Vec::new();
                    rows(other, "", &mut out);
                    let out = out.into_iter().map(|mut r| vec![r.remove(1)]).collect();
                    emit_table(&["value"], out, limit, emit);
                }
            }
        }
        Ok(())
    }

    /// Keys grouped by the part before the first `:`, found with SCAN so the server is not blocked.
    async fn schema(&self) -> Result<Vec<Field>> {
        let mut wire = self.wire.lock().await;
        let mut keys = Vec::new();
        let mut cursor = "0".to_string();
        for _ in 0..50 {
            let command = ["SCAN", &cursor, "COUNT", "200"].map(String::from).to_vec();
            let Reply::Array(mut parts) = wire.run(&[command]).await?.remove(0) else {
                return Err("SCAN is not available to this user".into());
            };
            if let Some(Reply::Array(found)) = parts.pop() {
                keys.extend(found.into_iter().filter_map(|k| if let Reply::Text(k) = k { Some(k) } else { None }));
            }
            cursor = match parts.pop() {
                Some(Reply::Text(next)) => next,
                _ => "0".into(),
            };
            if cursor == "0" || keys.len() >= SCAN_KEYS {
                break;
            }
        }
        keys.truncate(SCAN_KEYS);
        keys.sort();
        let types: Vec<Vec<String>> = keys.iter().map(|k| vec!["TYPE".into(), k.clone()]).collect();
        let replies = wire.run(&types).await?;
        Ok(keys
            .into_iter()
            .zip(replies)
            .map(|(key, kind)| {
                let group = key.split_once(':').map_or("(keys)", |(g, _)| g).to_string();
                Field::new(group, key, if let Reply::Text(t) = kind { t } else { "?".into() })
            })
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_and_guards() {
        assert_eq!(split(r#"set "a b" 'c' d\x """#).unwrap(), ["set", "a b", "c", r"d\x", ""]);
        assert!(split("get 'a").is_err());
        let cmd = |s: &str| split(s).unwrap();
        assert!(check(&cmd("GET a"), true).is_ok());
        assert!(check(&cmd("DEL a"), true).is_err());
        assert!(check(&cmd("DEL a"), false).is_ok());
        assert!(check(&cmd("subscribe x"), false).is_err());
        assert!(check(&cmd("memory purge"), true).is_err());
    }
}
