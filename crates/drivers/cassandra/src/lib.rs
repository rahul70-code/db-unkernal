//! Cassandra and ScyllaDB over the CQL native protocol v4, talking to a single node.

mod types;

use dbu_core::{Driver, Emit, Event, Field, Options, Result};
use dbu_transport::{AsyncReadExt, AsyncWriteExt, Stream};
use futures_util::lock::Mutex;
use types::{parse_type, render, Reader, Type};

const MAX_FRAME: usize = 64 * 1024 * 1024;
const PAGE: usize = 500;

mod op {
    pub const ERROR: u8 = 0x00;
    pub const STARTUP: u8 = 0x01;
    pub const READY: u8 = 0x02;
    pub const AUTHENTICATE: u8 = 0x03;
    pub const QUERY: u8 = 0x07;
    pub const RESULT: u8 = 0x08;
    pub const AUTH_RESPONSE: u8 = 0x0f;
    pub const AUTH_SUCCESS: u8 = 0x10;
}

struct Wire {
    stream: Stream,
    broken: bool,
}

impl Wire {
    async fn request(&mut self, opcode: u8, body: &[u8]) -> Result<(u8, Vec<u8>)> {
        if self.broken {
            return Err("this connection failed earlier; disconnect and connect again".into());
        }
        self.broken = true;
        let io = |e: std::io::Error| e.to_string();
        let mut frame = vec![0x04, 0, 0, 0, opcode];
        frame.extend_from_slice(&(body.len() as u32).to_be_bytes());
        frame.extend_from_slice(body);
        self.stream.write_all(&frame).await.map_err(io)?;
        self.stream.flush().await.map_err(io)?;

        let mut head = [0u8; 9];
        self.stream.read_exact(&mut head).await.map_err(io)?;
        let length = u32::from_be_bytes(head[5..].try_into().unwrap()) as usize;
        if head[0] != 0x84 || length > MAX_FRAME {
            return Err("not a Cassandra server speaking protocol v4".into());
        }
        let mut reply = vec![0; length];
        self.stream.read_exact(&mut reply).await.map_err(io)?;
        self.broken = false;

        // Warnings and tracing ids precede the body.
        let mut r = Reader(&reply);
        if head[1] & 0x02 != 0 {
            r.take(16)?;
        }
        if head[1] & 0x08 != 0 {
            for _ in 0..r.u16()? {
                r.string()?;
            }
        }
        let rest = r.0.to_vec();
        if head[4] == op::ERROR {
            let mut r = Reader(&rest);
            let code = r.i32()?;
            return Err(format!("ERROR 0x{code:04x}: {}", r.string()?));
        }
        Ok((head[4], rest))
    }

    async fn query(&mut self, cql: &str, paging: Option<&[u8]>) -> Result<Vec<u8>> {
        let mut body = (cql.len() as u32).to_be_bytes().to_vec();
        body.extend_from_slice(cql.as_bytes());
        body.extend_from_slice(&1u16.to_be_bytes()); // consistency ONE
        body.push(0x04 | if paging.is_some() { 0x08 } else { 0 });
        body.extend_from_slice(&(PAGE as i32).to_be_bytes());
        if let Some(state) = paging {
            body.extend_from_slice(&(state.len() as u32).to_be_bytes());
            body.extend_from_slice(state);
        }
        match self.request(op::QUERY, &body).await? {
            (op::RESULT, reply) => Ok(reply),
            _ => Err("unexpected reply from the server".into()),
        }
    }
}

struct Page {
    names: Vec<String>,
    rows: Vec<Vec<Option<String>>>,
    next: Option<Vec<u8>>,
}

/// `None` for statements that return no rows.
fn page(body: &[u8]) -> Result<Option<Page>> {
    let mut r = Reader(body);
    if r.i32()? != 2 {
        return Ok(None);
    }
    let flags = r.i32()?;
    let count = r.i32()?;
    let next = if flags & 0x02 != 0 { r.bytes()?.map(<[u8]>::to_vec) } else { None };
    let global = flags & 0x01 != 0;
    if global {
        r.string()?;
        r.string()?;
    }
    let mut names = Vec::new();
    let mut kinds: Vec<Type> = Vec::new();
    for _ in 0..count {
        if !global {
            r.string()?;
            r.string()?;
        }
        names.push(r.string()?);
        kinds.push(parse_type(&mut r, 0)?);
    }
    let mut rows = Vec::new();
    for _ in 0..r.i32()? {
        let row = kinds
            .iter()
            .map(|kind| r.bytes()?.map(|b| render(kind, b)).transpose())
            .collect::<Result<_>>()?;
        rows.push(row);
    }
    Ok(Some(Page { names, rows, next }))
}

/// Splits statements at semicolons outside quotes, dropping `--` comments.
fn statements(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut quote = None;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match quote {
            Some(q) => {
                current.push(c);
                if c == q {
                    quote = None;
                }
            }
            None if c == '-' && chars.peek() == Some(&'-') => {
                for skipped in chars.by_ref() {
                    if skipped == '\n' {
                        break;
                    }
                }
                current.push(' ');
            }
            None if c == ';' => out.push(std::mem::take(&mut current)),
            None => {
                if c == '\'' || c == '"' {
                    quote = Some(c);
                }
                current.push(c);
            }
        }
    }
    out.push(current);
    join_batches(out.into_iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()))
}

/// The semicolons inside `BEGIN BATCH … APPLY BATCH` belong to one statement.
fn join_batches(parts: impl Iterator<Item = String>) -> Vec<String> {
    let words = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ").to_ascii_uppercase();
    let opens = |s: &str| {
        let w = words(s);
        ["BEGIN BATCH", "BEGIN UNLOGGED BATCH", "BEGIN COUNTER BATCH"].iter().any(|p| w.starts_with(p))
    };
    let closes = |s: &str| words(s).ends_with("APPLY BATCH");
    let mut out: Vec<String> = Vec::new();
    let mut open = false;
    for part in parts {
        match out.last_mut() {
            Some(batch) if open => {
                batch.push_str(";\n");
                batch.push_str(&part);
                open = !closes(&part);
            }
            _ => {
                open = opens(&part) && !closes(&part);
                out.push(part);
            }
        }
    }
    out
}

fn reads(statement: &str) -> bool {
    let first = statement.split_whitespace().next().unwrap_or("").to_ascii_lowercase();
    first == "select" || first == "use"
}

pub struct Cassandra {
    wire: Mutex<Wire>,
    read_only: bool,
}

impl Cassandra {
    pub async fn connect(o: Options) -> Result<Self> {
        let mut wire = Wire { stream: Stream::open(&o).await?, broken: false };
        let mut startup = 1u16.to_be_bytes().to_vec();
        for text in ["CQL_VERSION", "3.0.0"] {
            startup.extend_from_slice(&(text.len() as u16).to_be_bytes());
            startup.extend_from_slice(text.as_bytes());
        }
        match wire.request(op::STARTUP, &startup).await?.0 {
            op::READY => {}
            op::AUTHENTICATE => {
                let token = format!("\0{}\0{}", o.user, o.password);
                let mut body = (token.len() as u32).to_be_bytes().to_vec();
                body.extend_from_slice(token.as_bytes());
                if wire.request(op::AUTH_RESPONSE, &body).await?.0 != op::AUTH_SUCCESS {
                    return Err("login was not accepted".into());
                }
            }
            _ => return Err("unexpected reply from the server".into()),
        }
        if !o.database.is_empty() {
            let keyspace = o.database.replace('"', "\"\"");
            wire.query(&format!("USE \"{keyspace}\""), None).await?;
        }
        Ok(Self { wire: Mutex::new(wire), read_only: o.read_only })
    }
}

impl Driver for Cassandra {
    async fn query(&self, text: &str, limit: usize, emit: Emit<'_>) -> Result<()> {
        let statements = statements(text);
        if self.read_only && !statements.iter().all(|s| reads(s)) {
            return Err("read-only session: only SELECT and USE are allowed".into());
        }
        let mut wire = self.wire.lock().await;
        for statement in statements {
            let mut paging: Option<Vec<u8>> = None;
            let mut kept = 0;
            let mut started = false;
            loop {
                let reply = wire.query(&statement, paging.as_deref()).await?;
                let Some(mut p) = page(&reply)? else {
                    emit(Event::Done { affected: 0, truncated: false });
                    break;
                };
                if !started {
                    emit(Event::Columns { names: std::mem::take(&mut p.names) });
                    started = true;
                }
                let room = limit - kept;
                let over = p.rows.len() > room;
                p.rows.truncate(room);
                kept += p.rows.len();
                if !p.rows.is_empty() {
                    emit(Event::Rows { rows: p.rows });
                }
                if over || p.next.is_none() || kept >= limit {
                    emit(Event::Done { affected: kept as u64, truncated: over || p.next.is_some() });
                    break;
                }
                paging = p.next;
            }
        }
        Ok(())
    }

    async fn schema(&self) -> Result<Vec<Field>> {
        let mut wire = self.wire.lock().await;
        let mut fields = Vec::new();
        let mut paging: Option<Vec<u8>> = None;
        loop {
            let reply = wire.query("SELECT keyspace_name, table_name, column_name, type FROM system_schema.columns", paging.as_deref()).await?;
            let Some(p) = page(&reply)? else { break };
            for row in p.rows {
                let mut r = row.into_iter().map(Option::unwrap_or_default);
                let (Some(keyspace), Some(table), Some(column), Some(kind)) = (r.next(), r.next(), r.next(), r.next()) else {
                    continue;
                };
                if !keyspace.starts_with("system") {
                    fields.push(Field::new(format!("{keyspace}.{table}"), column, kind));
                }
            }
            if p.next.is_none() || fields.len() > 100_000 {
                break;
            }
            paging = p.next;
        }
        Ok(fields)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_statements() {
        assert_eq!(statements("select ';' from t; -- drop;\n use k;"), ["select ';' from t", "use k"]);
        assert!(reads("SELECT 1") && !reads("delete from t"));
        let batch = statements("BEGIN BATCH insert into t (a) values (1); insert into t (a) values (2); APPLY BATCH; select 1");
        assert_eq!(batch.len(), 2);
        assert!(batch[0].ends_with("APPLY BATCH"));
    }
}
