//! MongoDB over OP_MSG, talking to a single server (no replica set discovery, no SRV).

mod parse;
mod scram;

use bson::{doc, Bson, Document};
use dbu_core::{emit_documents, Driver, Emit, Event, Field, Options, Result};
use dbu_transport::{AsyncReadExt, AsyncWriteExt, Stream};
use futures_util::lock::Mutex;
use serde_json::Value;

const OP_MSG: i32 = 2013;
const MAX_MESSAGE: usize = 50 * 1024 * 1024;

struct Wire {
    stream: Stream,
    request: i32,
    broken: bool,
}

impl Wire {
    /// Sends one command and returns the reply, turning server errors into `Err`.
    async fn command(&mut self, command: &Document) -> Result<Document> {
        if self.broken {
            return Err("this connection failed earlier; disconnect and connect again".into());
        }
        let mut body = Vec::new();
        command.to_writer(&mut body).map_err(|e| e.to_string())?;
        self.request += 1;
        let mut message = Vec::with_capacity(body.len() + 21);
        message.extend_from_slice(&(body.len() as i32 + 21).to_le_bytes());
        message.extend_from_slice(&self.request.to_le_bytes());
        message.extend_from_slice(&0i32.to_le_bytes());
        message.extend_from_slice(&OP_MSG.to_le_bytes());
        message.extend_from_slice(&0u32.to_le_bytes());
        message.push(0);
        message.extend_from_slice(&body);

        self.broken = true;
        let io = |e: std::io::Error| e.to_string();
        self.stream.write_all(&message).await.map_err(io)?;
        self.stream.flush().await.map_err(io)?;
        let mut head = [0u8; 16];
        self.stream.read_exact(&mut head).await.map_err(io)?;
        let length = i32::from_le_bytes(head[..4].try_into().unwrap()) as usize;
        let opcode = i32::from_le_bytes(head[12..].try_into().unwrap());
        if opcode != OP_MSG || !(21..=MAX_MESSAGE).contains(&length) {
            return Err("not a MongoDB server (unreadable reply)".into());
        }
        let mut rest = vec![0; length - 16];
        self.stream.read_exact(&mut rest).await.map_err(io)?;
        self.broken = false;
        let reply = Document::from_reader(&rest[5..]).map_err(|e| e.to_string())?;

        let ok = match reply.get("ok") {
            Some(Bson::Double(v)) => *v == 1.0,
            Some(Bson::Int32(v)) => *v == 1,
            Some(Bson::Int64(v)) => *v == 1,
            _ => false,
        };
        if !ok {
            return Err(reply.get_str("errmsg").unwrap_or("the server rejected the command").to_string());
        }
        if let Ok(errors) = reply.get_array("writeErrors") {
            if let Some(Bson::Document(first)) = errors.first() {
                return Err(first.get_str("errmsg").unwrap_or("write failed").to_string());
            }
        }
        Ok(reply)
    }
}

async fn authenticate(wire: &mut Wire, o: &Options) -> Result<()> {
    let source = if o.auth_database.is_empty() { "admin" } else { &o.auth_database };
    let mut nonce = [0u8; 18];
    getrandom::fill(&mut nonce).map_err(|e| e.to_string())?;
    let client = scram::Client::new(&o.user, nonce.iter().map(|b| format!("{b:02x}")).collect());
    let binary = |text: String| bson::Binary { subtype: bson::spec::BinarySubtype::Generic, bytes: text.into_bytes() };
    let payload = |reply: &Document| -> Result<String> {
        let bytes = reply.get_binary_generic("payload").map_err(|e| e.to_string())?;
        Ok(String::from_utf8_lossy(bytes).into_owned())
    };

    let start = wire
        .command(&doc! { "saslStart": 1, "mechanism": "SCRAM-SHA-256", "payload": binary(client.first()), "$db": source })
        .await?;
    let id = start.get("conversationId").cloned().ok_or("malformed login reply")?;
    let proof = client.proof(&o.password, &payload(&start)?)?;
    let mut reply = wire
        .command(&doc! { "saslContinue": 1, "conversationId": id.clone(), "payload": binary(proof.message.clone()), "$db": source })
        .await?;
    proof.verify(&payload(&reply)?)?;
    for _ in 0..2 {
        if reply.get_bool("done").unwrap_or(false) {
            return Ok(());
        }
        reply = wire
            .command(&doc! { "saslContinue": 1, "conversationId": id.clone(), "payload": binary(String::new()), "$db": source })
            .await?;
    }
    Err("login did not complete".into())
}

fn json(document: Bson) -> Value {
    document.into_relaxed_extjson()
}

pub struct MongoDb {
    wire: Mutex<Wire>,
    database: String,
    read_only: bool,
}

impl MongoDb {
    pub async fn connect(o: Options) -> Result<Self> {
        let mut wire = Wire { stream: Stream::open(&o).await?, request: 0, broken: false };
        wire.command(&doc! { "hello": 1, "$db": "admin" }).await?;
        if !o.user.is_empty() {
            authenticate(&mut wire, &o).await?;
        }
        let database = if o.database.is_empty() { "test".to_string() } else { o.database.clone() };
        // Fails now, not on the first query, if the server needs a login.
        wire.command(&doc! { "listCollections": 1, "nameOnly": true, "$db": &database }).await?;
        Ok(Self { wire: Mutex::new(wire), database, read_only: o.read_only })
    }

    /// Follows a cursor until `limit` documents are held, then closes it.
    async fn drain(&self, wire: &mut Wire, first: &Document, limit: usize) -> Result<(Vec<Value>, bool)> {
        let mut cursor = first.get_document("cursor").map_err(|e| e.to_string())?.clone();
        let collection = cursor.get_str("ns").unwrap_or("").split_once('.').map_or("", |(_, c)| c).to_string();
        let mut batch = cursor.get_array("firstBatch").map_err(|e| e.to_string())?.clone();
        let mut documents = Vec::new();
        loop {
            let id = cursor.get_i64("id").unwrap_or(0);
            let room = limit - documents.len();
            let over = batch.len() > room;
            documents.extend(batch.into_iter().take(room).map(json));
            if id == 0 {
                return Ok((documents, over));
            }
            if documents.len() >= limit {
                wire.command(&doc! { "killCursors": &collection, "cursors": [id], "$db": &self.database }).await?;
                return Ok((documents, true));
            }
            let more = wire.command(&doc! { "getMore": id, "collection": &collection, "$db": &self.database }).await?;
            cursor = more.get_document("cursor").map_err(|e| e.to_string())?.clone();
            batch = cursor.get_array("nextBatch").map_err(|e| e.to_string())?.clone();
        }
    }
}

impl Driver for MongoDb {
    async fn query(&self, text: &str, limit: usize, emit: Emit<'_>) -> Result<()> {
        let parsed = parse::parse(text)?;
        if self.read_only && !parsed.reads {
            return Err("read-only session: only read commands are allowed".into());
        }
        let Bson::Document(mut command) = Bson::try_from(parsed.command).map_err(|e| e.to_string())? else {
            return Err("a command must be a document".into());
        };
        if !command.contains_key("$db") {
            command.insert("$db", &self.database);
        }
        let mut wire = self.wire.lock().await;
        let reply = wire.command(&command).await?;
        if reply.contains_key("cursor") {
            let (documents, truncated) = self.drain(&mut wire, &reply, limit).await?;
            emit_documents(&documents, truncated, emit);
        } else if let Ok(values) = reply.get_array("values") {
            let truncated = values.len() > limit;
            emit_documents(&values.iter().take(limit).cloned().map(json).collect::<Vec<_>>(), truncated, emit);
        } else if matches!(command.keys().next().map(String::as_str), Some("insert" | "update" | "delete")) {
            let affected = reply.get_i32("n").map_or(0, |n| n.max(0) as u64);
            emit(Event::Done { affected, truncated: false });
        } else {
            let mut summary = reply;
            summary.remove("$clusterTime");
            summary.remove("operationTime");
            emit_documents(&[json(Bson::Document(summary))], false, emit);
        }
        Ok(())
    }

    /// Collections of the chosen database; fields are taken from one sample document.
    async fn schema(&self) -> Result<Vec<Field>> {
        let mut wire = self.wire.lock().await;
        let reply = wire.command(&doc! { "listCollections": 1, "nameOnly": true, "$db": &self.database }).await?;
        let (collections, _) = self.drain(&mut wire, &reply, 200).await?;
        let mut names: Vec<&str> = collections.iter().filter_map(|c| c.get("name")?.as_str()).collect();
        names.sort_unstable();
        let mut fields = Vec::new();
        for name in names {
            let sample = wire.command(&doc! { "find": name, "limit": 1, "singleBatch": true, "$db": &self.database }).await?;
            let document = sample.get_document("cursor").ok().and_then(|c| c.get_array("firstBatch").ok()?.first().cloned());
            match document {
                Some(Bson::Document(d)) => {
                    for (key, value) in d {
                        fields.push(Field::new(name, key, format!("{:?}", value.element_type()).to_lowercase()));
                    }
                }
                _ => fields.push(Field::new(name, "(empty)", "")),
            }
        }
        Ok(fields)
    }
}
