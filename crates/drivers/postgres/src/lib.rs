//! Postgres over the bridge, using the simple query protocol so every type arrives as text.

mod tls;

use std::pin::pin;

use dbu_core::{Driver, Emit, Event, Field, Options, Result, BATCH};
use dbu_transport::WsStream;
use futures_util::StreamExt;
use tokio_postgres::config::SslMode;
use tokio_postgres::{Client, Config, SimpleQueryMessage};

pub struct Postgres {
    client: Client,
    bridge_url: String,
    token: String,
    tls: Option<tls::Connector>,
}

fn message(e: tokio_postgres::Error) -> String {
    if let Some(db) = e.as_db_error() {
        let mut out = format!("{}: {}", db.severity(), db.message());
        if let Some(detail) = db.detail() {
            out.push_str(&format!("\nDETAIL: {detail}"));
        }
        if let Some(hint) = db.hint() {
            out.push_str(&format!("\nHINT: {hint}"));
        }
        return out;
    }
    match std::error::Error::source(&e) {
        Some(source) => format!("{e}: {source}"),
        None => e.to_string(),
    }
}

impl Postgres {
    pub async fn connect(o: Options) -> Result<Self> {
        let tls = dbu_transport::tls_for(&o)?.map(tls::Connector);
        let mut config = Config::new();
        config
            .user(&o.user)
            .password(&o.password)
            .dbname(&o.database)
            .application_name("db-unkernal")
            .ssl_mode(if tls.is_some() { SslMode::Require } else { SslMode::Disable });

        let stream = WsStream::connect(&o.bridge_url, &o.token).await.map_err(|e| e.to_string())?;
        macro_rules! start {
            ($connector:expr) => {{
                let (client, connection) = config.connect_raw(stream, $connector).await.map_err(message)?;
                wasm_bindgen_futures::spawn_local(async move {
                    let _ = connection.await;
                });
                client
            }};
        }
        let client = match &tls {
            Some(t) => start!(t.clone()),
            None => start!(tokio_postgres::NoTls),
        };
        if o.read_only {
            // A guard against accidents; SQL typed by the user can still turn it off.
            client
                .batch_execute("SET default_transaction_read_only = on")
                .await
                .map_err(message)?;
        }
        Ok(Self { client, bridge_url: o.bridge_url, token: o.token, tls })
    }
}

impl Driver for Postgres {
    /// Runs one or more statements, keeping at most `limit` rows per result set.
    /// Extra rows are discarded rather than cancelled, so writes are never rolled back.
    async fn query(&self, sql: &str, limit: usize, emit: Emit<'_>) -> Result<()> {
        let stream = self.client.simple_query_raw(sql).await.map_err(message)?;
        let mut stream = pin!(stream);
        let mut batch: Vec<Vec<Option<String>>> = Vec::new();
        let mut count = 0usize;
        let mut truncated = false;
        while let Some(item) = stream.next().await {
            match item.map_err(message)? {
                SimpleQueryMessage::RowDescription(columns) => {
                    count = 0;
                    truncated = false;
                    emit(Event::Columns { names: columns.iter().map(|c| c.name().to_string()).collect() });
                }
                SimpleQueryMessage::Row(row) => {
                    if count < limit {
                        count += 1;
                        batch.push((0..row.len()).map(|i| row.get(i).map(str::to_string)).collect());
                        if batch.len() == BATCH {
                            emit(Event::Rows { rows: std::mem::take(&mut batch) });
                        }
                    } else {
                        truncated = true;
                    }
                }
                SimpleQueryMessage::CommandComplete(affected) => {
                    if !batch.is_empty() {
                        emit(Event::Rows { rows: std::mem::take(&mut batch) });
                    }
                    emit(Event::Done { affected, truncated });
                }
                _ => {}
            }
        }
        Ok(())
    }

    /// Asks the server to cancel the running statement, over a second connection.
    async fn cancel(&self) -> Result<()> {
        let stream = WsStream::connect(&self.bridge_url, &self.token).await.map_err(|e| e.to_string())?;
        let token = self.client.cancel_token();
        match &self.tls {
            Some(t) => token.cancel_query_raw(stream, t.clone()).await,
            None => token.cancel_query_raw(stream, tokio_postgres::NoTls).await,
        }
        .map_err(message)
    }

    async fn schema(&self) -> Result<Vec<Field>> {
        let messages = self.client.simple_query(SCHEMA_SQL).await.map_err(message)?;
        Ok(messages
            .iter()
            .filter_map(|m| match m {
                SimpleQueryMessage::Row(row) => Some(Field::new(
                    format!("{}.{}", row.get(0)?, row.get(1)?),
                    row.get(2)?,
                    row.get(3)?,
                )),
                _ => None,
            })
            .collect())
    }
}

/// Columns of every user table and view: schema, table, column, type.
const SCHEMA_SQL: &str = "SELECT n.nspname, c.relname, a.attname, format_type(a.atttypid, a.atttypmod) \
FROM pg_catalog.pg_class c \
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped \
WHERE c.relkind IN ('r','v','m','p','f') AND n.nspname NOT IN ('pg_catalog','information_schema') \
AND n.nspname NOT LIKE 'pg\\_toast%' \
ORDER BY 1, 2, a.attnum";
