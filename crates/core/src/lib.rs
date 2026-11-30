//! What every driver shares: connection options, the streamed result model and the `Driver` trait.

use serde::Serialize;
use serde_json::Value;

pub const BATCH: usize = 500;

#[derive(Clone)]
pub struct Options {
    /// WebSocket URL of the bridge, already carrying the target host and port.
    pub bridge_url: String,
    pub token: String,
    pub host: String,
    pub user: String,
    pub password: String,
    pub database: String,
    /// MongoDB only: the database that holds the user.
    pub auth_database: String,
    /// `disable`, `verify` or `no-verify`.
    pub tls: String,
    pub ca_pem: Option<String>,
    /// The name expected in the server's certificate, when it differs from the host connected to.
    pub tls_server_name: Option<String>,
    /// A client certificate and its unencrypted private key, for servers that require one.
    pub client_cert_pem: Option<String>,
    pub client_key_pem: Option<String>,
    pub read_only: bool,
}

/// One piece of a streamed query result.
#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Event {
    /// Starts a new result set.
    Columns { names: Vec<String> },
    /// A batch of rows. `None` is NULL or a missing field.
    Rows { rows: Vec<Vec<Option<String>>> },
    /// Ends a statement. `truncated` means rows beyond the limit were discarded.
    Done { affected: u64, truncated: bool },
}

pub type Emit<'a> = &'a mut dyn FnMut(Event);
pub type Result<T> = std::result::Result<T, String>;

/// One field of something browsable (a table, collection or key space).
#[derive(Debug, Serialize)]
pub struct Field {
    pub container: String,
    pub name: String,
    pub kind: String,
}

impl Field {
    pub fn new(container: impl Into<String>, name: impl Into<String>, kind: impl Into<String>) -> Self {
        Self { container: container.into(), name: name.into(), kind: kind.into() }
    }
}

// Drivers run on the single browser thread, so their futures need not be `Send`.
#[allow(async_fn_in_trait)]
pub trait Driver {
    /// Runs the text in the database's own language, keeping at most `limit` rows per result.
    async fn query(&self, text: &str, limit: usize, emit: Emit<'_>) -> Result<()>;
    async fn schema(&self) -> Result<Vec<Field>>;
    async fn cancel(&self) -> Result<()> {
        Err("this database does not support cancelling a running request".into())
    }
}

/// Emits a finished table.
pub fn emit_table(columns: &[&str], mut rows: Vec<Vec<Option<String>>>, limit: usize, emit: Emit<'_>) {
    let truncated = rows.len() > limit;
    rows.truncate(limit);
    emit(Event::Columns { names: columns.iter().map(|c| c.to_string()).collect() });
    let affected = rows.len() as u64;
    while !rows.is_empty() {
        let rest = rows.split_off(rows.len().min(BATCH));
        emit(Event::Rows { rows: std::mem::replace(&mut rows, rest) });
    }
    emit(Event::Done { affected, truncated });
}

fn cell(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        // MongoDB extended JSON wrappers read better unwrapped.
        Value::Object(map) if map.len() == 1 && (map.contains_key("$oid") || map.contains_key("$date")) => {
            map.values().next().and_then(cell)
        }
        other => Some(other.to_string()),
    }
}

/// Emits JSON documents as a table whose columns are the union of their keys.
pub fn emit_documents(documents: &[Value], truncated: bool, emit: Emit<'_>) {
    let mut names: Vec<String> = Vec::new();
    for document in documents {
        match document.as_object() {
            Some(map) => {
                for key in map.keys() {
                    if !names.contains(key) {
                        names.push(key.clone());
                    }
                }
            }
            None if !names.iter().any(|n| n == "value") => names.push("value".into()),
            None => {}
        }
    }
    let rows: Vec<Vec<Option<String>>> = documents
        .iter()
        .map(|d| {
            names
                .iter()
                .map(|n| match d.as_object() {
                    Some(map) => map.get(n).and_then(cell),
                    None => (n == "value").then(|| cell(d)).flatten(),
                })
                .collect()
        })
        .collect();
    emit(Event::Columns { names });
    let affected = rows.len() as u64;
    for chunk in rows.chunks(BATCH) {
        emit(Event::Rows { rows: chunk.to_vec() });
    }
    emit(Event::Done { affected, truncated });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn documents_become_a_table() {
        let docs = [serde_json::json!({"_id": {"$oid": "ab"}, "a": 1}), serde_json::json!({"b": null})];
        let mut events = Vec::new();
        emit_documents(&docs, false, &mut |e| events.push(format!("{e:?}")));
        assert!(events[0].contains(r#"["_id", "a", "b"]"#));
        assert!(events[1].contains(r#"[Some("ab"), Some("1"), None]"#));
    }
}
