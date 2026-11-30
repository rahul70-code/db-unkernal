//! JavaScript API used by the Web Worker.

use dbu_core::{Driver, Emit, Field, Options, Result};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsOptions {
    engine: String,
    bridge_url: String,
    token: String,
    host: String,
    user: String,
    password: String,
    database: String,
    #[serde(default)]
    auth_database: String,
    tls: String,
    ca_pem: Option<String>,
    tls_server_name: Option<String>,
    client_cert_pem: Option<String>,
    client_key_pem: Option<String>,
    read_only: bool,
}

/// Declares the enum of drivers and forwards `Driver` calls to the one in use.
macro_rules! drivers {
    ($($engine:literal => $variant:ident($driver:ty)),* $(,)?) => {
        enum Any { $($variant($driver)),* }

        impl Any {
            async fn connect(engine: &str, options: Options) -> Result<Self> {
                match engine {
                    $($engine => <$driver>::connect(options).await.map(Any::$variant),)*
                    other => Err(format!("unsupported database: {other}")),
                }
            }
        }

        impl Driver for Any {
            async fn query(&self, text: &str, limit: usize, emit: Emit<'_>) -> Result<()> {
                match self { $(Any::$variant(d) => d.query(text, limit, emit).await),* }
            }
            async fn schema(&self) -> Result<Vec<Field>> {
                match self { $(Any::$variant(d) => d.schema().await),* }
            }
            async fn cancel(&self) -> Result<()> {
                match self { $(Any::$variant(d) => d.cancel().await),* }
            }
        }
    };
}

drivers! {
    "postgres" => Postgres(dbu_postgres::Postgres),
    "mysql" => MySql(dbu_mysql::MySql),
    "redis" => Redis(dbu_redis::Redis),
    "mongodb" => MongoDb(dbu_mongodb::MongoDb),
    "cassandra" => Cassandra(dbu_cassandra::Cassandra),
    "qdrant" => Http(dbu_http::Http),
}

#[wasm_bindgen(start)]
fn start() {
    console_error_panic_hook::set_once();
}

fn error(message: impl AsRef<str>) -> JsValue {
    js_sys::Error::new(message.as_ref()).into()
}

fn to_js(value: &impl Serialize) -> std::result::Result<JsValue, serde_wasm_bindgen::Error> {
    value.serialize(&serde_wasm_bindgen::Serializer::new().serialize_missing_as_null(true))
}

#[wasm_bindgen]
pub struct Connection(Any);

#[wasm_bindgen]
impl Connection {
    pub async fn connect(options: JsValue) -> std::result::Result<Connection, JsValue> {
        let o: JsOptions = serde_wasm_bindgen::from_value(options).map_err(|e| error(e.to_string()))?;
        let options = Options {
            bridge_url: o.bridge_url,
            token: o.token,
            host: o.host,
            user: o.user,
            password: o.password,
            database: o.database,
            auth_database: o.auth_database,
            tls: o.tls,
            ca_pem: o.ca_pem,
            tls_server_name: o.tls_server_name,
            client_cert_pem: o.client_cert_pem,
            client_key_pem: o.client_key_pem,
            read_only: o.read_only,
        };
        Any::connect(&o.engine, options).await.map(Connection).map_err(error)
    }

    pub async fn query(&self, text: String, limit: usize, on_event: js_sys::Function) -> std::result::Result<(), JsValue> {
        self.0
            .query(&text, limit, &mut |event| {
                if let Ok(value) = to_js(&event) {
                    let _ = on_event.call1(&JsValue::NULL, &value);
                }
            })
            .await
            .map_err(error)
    }

    /// `[{ container, name, kind }]` for everything that can be browsed.
    pub async fn schema(&self) -> std::result::Result<JsValue, JsValue> {
        let fields = self.0.schema().await.map_err(error)?;
        to_js(&fields).map_err(|e| error(e.to_string()))
    }

    pub async fn cancel(&self) -> std::result::Result<(), JsValue> {
        self.0.cancel().await.map_err(error)
    }
}
