//! MySQL and MariaDB over the client/server protocol, using text results.

use dbu_core::{Driver, Emit, Event, Field, Options, Result, BATCH};
use dbu_transport::{tls_for, AsyncReadExt, AsyncWriteExt, Stream};
use futures_util::lock::Mutex;
use sha1::Sha1;
use sha2::{Digest, Sha256};

const WITH_DB: u32 = 0x8;
const PROTOCOL_41: u32 = 0x200;
const SSL: u32 = 0x800;
const BASE: u32 = 0x1 | PROTOCOL_41 | 0x2000 | 0x8000 | 0x10000 | 0x20000 | 0x80000 | 0x0100_0000;
const MORE_RESULTS: u16 = 0x8;
const MAX_PACKET: usize = 0x00ff_ffff;
const MAX_PAYLOAD: usize = 64 * 1024 * 1024;

struct Wire {
    stream: Stream,
    sequence: u8,
    broken: bool,
}

fn io(e: std::io::Error) -> String {
    e.to_string()
}

impl Wire {
    async fn read(&mut self) -> Result<Vec<u8>> {
        let mut payload = Vec::new();
        loop {
            let mut head = [0u8; 4];
            self.stream.read_exact(&mut head).await.map_err(io)?;
            let len = u32::from_le_bytes([head[0], head[1], head[2], 0]) as usize;
            self.sequence = head[3].wrapping_add(1);
            if payload.len() + len > MAX_PAYLOAD {
                return Err("a row is too large to show".into());
            }
            let start = payload.len();
            payload.resize(start + len, 0);
            self.stream.read_exact(&mut payload[start..]).await.map_err(io)?;
            if len < MAX_PACKET {
                return Ok(payload);
            }
        }
    }

    async fn write(&mut self, payload: &[u8]) -> Result<()> {
        let mut out = Vec::with_capacity(payload.len() + 8);
        let mut rest = payload;
        loop {
            let len = rest.len().min(MAX_PACKET);
            out.extend_from_slice(&(len as u32).to_le_bytes()[..3]);
            out.push(self.sequence);
            self.sequence = self.sequence.wrapping_add(1);
            out.extend_from_slice(&rest[..len]);
            rest = &rest[len..];
            if len < MAX_PACKET {
                break;
            }
        }
        self.stream.write_all(&out).await.map_err(io)?;
        self.stream.flush().await.map_err(io)
    }

    async fn command(&mut self, sql: &str) -> Result<()> {
        self.sequence = 0;
        let mut payload = vec![0x03];
        payload.extend_from_slice(sql.as_bytes());
        self.write(&payload).await
    }
}

/// A cursor over one packet; every read is bounds checked.
struct Packet<'a>(&'a [u8]);

impl<'a> Packet<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        if n > self.0.len() {
            return Err("malformed reply from the server".into());
        }
        let (head, tail) = self.0.split_at(n);
        self.0 = tail;
        Ok(head)
    }
    fn int(&mut self, bytes: usize) -> Result<u64> {
        Ok(self.take(bytes)?.iter().rev().fold(0, |n, &b| n << 8 | u64::from(b)))
    }
    fn lenenc(&mut self) -> Result<Option<u64>> {
        Ok(match self.int(1)? {
            0xfb => None,
            0xfc => Some(self.int(2)?),
            0xfd => Some(self.int(3)?),
            0xfe => Some(self.int(8)?),
            n => Some(n),
        })
    }
    fn lenenc_bytes(&mut self) -> Result<Option<&'a [u8]>> {
        match self.lenenc()? {
            Some(n) => self.take(n as usize).map(Some),
            None => Ok(None),
        }
    }
    fn zstring(&mut self) -> Result<&'a [u8]> {
        let end = self.0.iter().position(|&b| b == 0).unwrap_or(self.0.len());
        let text = self.take(end)?;
        let _ = self.take(1);
        Ok(text)
    }
}

fn server_error(payload: &[u8]) -> String {
    let mut p = Packet(&payload[1..]);
    let code = p.int(2).unwrap_or(0);
    if p.0.first() == Some(&b'#') {
        let _ = p.take(6);
    }
    format!("ERROR {code}: {}", String::from_utf8_lossy(p.0))
}

fn xor(a: &[u8], b: &[u8]) -> Vec<u8> {
    a.iter().zip(b).map(|(x, y)| x ^ y).collect()
}

fn scramble(plugin: &str, password: &str, nonce: &[u8]) -> Result<Vec<u8>> {
    if password.is_empty() {
        return Ok(Vec::new());
    }
    match plugin {
        "mysql_native_password" => {
            let once = Sha1::digest(password.as_bytes());
            let twice = Sha1::digest(once);
            Ok(xor(&once, &Sha1::new().chain_update(nonce).chain_update(twice).finalize()))
        }
        "caching_sha2_password" => {
            let once = Sha256::digest(password.as_bytes());
            let twice = Sha256::digest(once);
            Ok(xor(&once, &Sha256::new().chain_update(twice).chain_update(nonce).finalize()))
        }
        other => Err(format!("unsupported login method: {other}")),
    }
}

pub struct MySql {
    wire: Mutex<Wire>,
    options: Options,
    thread: u64,
}

/// Connects and logs in, returning the server's thread id.
async fn login(o: &Options) -> Result<(Wire, u64)> {
    let tls = tls_for(o)?;
    let mut wire = Wire { stream: Stream::plain(o).await?, sequence: 0, broken: false };
    let greeting = wire.read().await?;
    if greeting.first() == Some(&0xff) {
        return Err(server_error(&greeting));
    }
    let mut p = Packet(&greeting);
    if p.int(1)? != 10 {
        return Err("not a MySQL server".into());
    }
    p.zstring()?;
    let thread = p.int(4)?;
    let mut nonce = p.take(8)?.to_vec();
    p.take(1)?;
    let mut server = p.int(2)? as u32;
    p.take(3)?;
    server |= (p.int(2)? as u32) << 16;
    let auth_len = p.int(1)? as usize;
    p.take(10)?;
    let second = p.take(13.max(auth_len.saturating_sub(8)))?;
    nonce.extend_from_slice(second.strip_suffix(&[0]).unwrap_or(second));
    let mut plugin = String::from_utf8_lossy(p.zstring()?).into_owned();
    if server & PROTOCOL_41 == 0 {
        return Err("the server is too old (needs protocol 4.1)".into());
    }

    let mut flags = BASE;
    if !o.database.is_empty() {
        flags |= WITH_DB;
    }
    if tls.is_some() {
        if server & SSL == 0 {
            return Err("the server does not offer TLS; set TLS to Off".into());
        }
        flags |= SSL;
    }
    let mut head = Vec::new();
    head.extend_from_slice(&flags.to_le_bytes());
    head.extend_from_slice(&(MAX_PACKET as u32).to_le_bytes());
    head.push(45); // utf8mb4
    head.extend_from_slice(&[0; 23]);
    if let Some(tls) = &tls {
        wire.write(&head).await?;
        let Wire { stream, sequence, broken } = wire;
        wire = Wire { stream: stream.upgrade(tls).await?, sequence, broken };
    }

    let auth = scramble(&plugin, &o.password, &nonce).or_else(|_| {
        plugin = "caching_sha2_password".into();
        scramble(&plugin, &o.password, &nonce)
    })?;
    let mut response = head;
    response.extend_from_slice(o.user.as_bytes());
    response.push(0);
    response.push(auth.len() as u8);
    response.extend_from_slice(&auth);
    if !o.database.is_empty() {
        response.extend_from_slice(o.database.as_bytes());
        response.push(0);
    }
    response.extend_from_slice(plugin.as_bytes());
    response.push(0);
    wire.write(&response).await?;

    loop {
        let reply = wire.read().await?;
        match reply.first() {
            Some(0x00) => return Ok((wire, thread)),
            Some(0xff) => return Err(server_error(&reply)),
            Some(0xfe) => {
                let mut p = Packet(&reply[1..]);
                plugin = String::from_utf8_lossy(p.zstring()?).into_owned();
                nonce = p.0.strip_suffix(&[0]).unwrap_or(p.0).to_vec();
                let auth = scramble(&plugin, &o.password, &nonce)?;
                wire.write(&auth).await?;
            }
            // caching_sha2_password: 3 = accepted from cache, 4 = send the password itself.
            Some(0x01) if reply.get(1) == Some(&3) => {}
            Some(0x01) if reply.get(1) == Some(&4) => {
                if !wire.stream.is_secure() {
                    return Err("this login needs TLS the first time; turn TLS on".into());
                }
                let mut clear = o.password.as_bytes().to_vec();
                clear.push(0);
                wire.write(&clear).await?;
            }
            _ => return Err("unexpected reply during login".into()),
        }
    }
}

struct Column {
    name: String,
    binary: bool,
}

fn column(payload: &[u8]) -> Result<Column> {
    let mut p = Packet(payload);
    for _ in 0..4 {
        p.lenenc_bytes()?;
    }
    let name = String::from_utf8_lossy(p.lenenc_bytes()?.unwrap_or_default()).into_owned();
    p.lenenc_bytes()?;
    p.lenenc()?;
    let charset = p.int(2)?;
    Ok(Column { name, binary: charset == 63 })
}

fn value(bytes: &[u8], binary: bool) -> String {
    match std::str::from_utf8(bytes) {
        // Numbers and dates also use the binary character set, as plain ASCII.
        Ok(text) if !binary || !text.chars().any(|c| c.is_control() && !c.is_whitespace()) => text.into(),
        _ => format!("0x{}", bytes.iter().map(|b| format!("{b:02x}")).collect::<String>()),
    }
}

/// Reads every result of the last command. Rows past the limit are discarded, not cancelled.
async fn results(wire: &mut Wire, limit: usize, emit: Emit<'_>) -> Result<()> {
    loop {
        let first = wire.read().await?;
        let status = match first.first() {
            Some(0xff) => {
                // A server error ends the command cleanly.
                wire.broken = false;
                return Err(server_error(&first));
            }
            Some(0x00) => {
                let mut p = Packet(&first[1..]);
                let affected = p.lenenc()?.unwrap_or(0);
                p.lenenc()?;
                emit(Event::Done { affected, truncated: false });
                p.int(2)? as u16
            }
            Some(0xfb) => return Err("LOAD DATA LOCAL is not supported".into()),
            _ => {
                let count = Packet(&first).lenenc()?.unwrap_or(0);
                let mut columns = Vec::new();
                for _ in 0..count {
                    columns.push(column(&wire.read().await?)?);
                }
                emit(Event::Columns { names: columns.iter().map(|c| c.name.clone()).collect() });
                let mut batch = Vec::new();
                let (mut kept, mut truncated) = (0usize, false);
                let status = loop {
                    let packet = wire.read().await?;
                    if packet.first() == Some(&0xff) {
                        wire.broken = false;
                        return Err(server_error(&packet));
                    }
                    if packet.first() == Some(&0xfe) && packet.len() < MAX_PACKET {
                        let mut p = Packet(&packet[1..]);
                        p.lenenc()?;
                        p.lenenc()?;
                        break p.int(2)? as u16;
                    }
                    if kept >= limit {
                        truncated = true;
                        continue;
                    }
                    kept += 1;
                    let mut p = Packet(&packet);
                    let mut row = Vec::with_capacity(columns.len());
                    for c in &columns {
                        row.push(p.lenenc_bytes()?.map(|b| value(b, c.binary)));
                    }
                    batch.push(row);
                    if batch.len() == BATCH {
                        emit(Event::Rows { rows: std::mem::take(&mut batch) });
                    }
                };
                if !batch.is_empty() {
                    emit(Event::Rows { rows: batch });
                }
                emit(Event::Done { affected: kept as u64, truncated });
                status
            }
        };
        if status & MORE_RESULTS == 0 {
            return Ok(());
        }
    }
}

async fn run(wire: &mut Wire, sql: &str, limit: usize, emit: Emit<'_>) -> Result<()> {
    if wire.broken {
        return Err("this connection failed earlier; disconnect and connect again".into());
    }
    wire.broken = true;
    wire.command(sql).await?;
    results(wire, limit, emit).await?;
    wire.broken = false;
    Ok(())
}

impl MySql {
    pub async fn connect(o: Options) -> Result<Self> {
        let (mut wire, thread) = login(&o).await?;
        if o.read_only {
            // A guard against accidents; SQL typed by the user can still turn it off.
            run(&mut wire, "SET SESSION TRANSACTION READ ONLY", 0, &mut |_| {}).await?;
        }
        Ok(Self { wire: Mutex::new(wire), options: o, thread })
    }
}

impl Driver for MySql {
    async fn query(&self, text: &str, limit: usize, emit: Emit<'_>) -> Result<()> {
        run(&mut *self.wire.lock().await, text, limit, emit).await
    }

    async fn schema(&self) -> Result<Vec<Field>> {
        const SQL: &str = "SELECT table_schema, table_name, column_name, column_type FROM information_schema.columns \
WHERE table_schema NOT IN ('mysql','information_schema','performance_schema','sys') ORDER BY table_schema, table_name, ordinal_position";
        let mut fields = Vec::new();
        run(&mut *self.wire.lock().await, SQL, 100_000, &mut |event| {
            if let Event::Rows { rows } = event {
                fields.extend(rows.into_iter().filter_map(|r| {
                    let mut r = r.into_iter().map(Option::unwrap_or_default);
                    let container = format!("{}.{}", r.next()?, r.next()?);
                    Some(Field::new(container, r.next()?, r.next()?))
                }));
            }
        })
        .await?;
        Ok(fields)
    }

    /// Stops the running statement from a second connection.
    async fn cancel(&self) -> Result<()> {
        let (mut wire, _) = login(&self.options).await?;
        run(&mut wire, &format!("KILL QUERY {}", self.thread), 0, &mut |_| {}).await
    }
}
