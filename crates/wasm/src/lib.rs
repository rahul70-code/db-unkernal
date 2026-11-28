//! JavaScript API used by the Web Worker.

use dbu_postgres::{Options, Postgres, SCHEMA_SQL};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsOptions {
    bridge_url: String,
    token: String,
    host: String,
    user: String,
    password: String,
    database: String,
    tls: String,
    ca_pem: Option<String>,
    read_only: bool,
}

#[wasm_bindgen(start)]
fn start() {
    console_error_panic_hook::set_once();
}

fn error(message: impl AsRef<str>) -> JsValue {
    js_sys::Error::new(message.as_ref()).into()
}

#[wasm_bindgen]
pub struct Connection(Postgres);

#[wasm_bindgen]
impl Connection {
    pub async fn connect(options: JsValue) -> Result<Connection, JsValue> {
        let o: JsOptions = serde_wasm_bindgen::from_value(options).map_err(|e| error(e.to_string()))?;
        Postgres::connect(Options {
            bridge_url: o.bridge_url,
            token: o.token,
            host: o.host,
            user: o.user,
            password: o.password,
            database: o.database,
            tls: o.tls,
            ca_pem: o.ca_pem,
            read_only: o.read_only,
        })
        .await
        .map(Connection)
        .map_err(error)
    }

    pub async fn query(&self, sql: String, limit: usize, on_event: js_sys::Function) -> Result<(), JsValue> {
        let serializer = serde_wasm_bindgen::Serializer::new().serialize_missing_as_null(true);
        self.0
            .query(&sql, limit, |event| {
                if let Ok(value) = event.serialize(&serializer) {
                    let _ = on_event.call1(&JsValue::NULL, &value);
                }
            })
            .await
            .map_err(error)
    }

    pub async fn cancel(&self) -> Result<(), JsValue> {
        self.0.cancel().await.map_err(error)
    }
}

#[wasm_bindgen(js_name = schemaSql)]
pub fn schema_sql() -> String {
    SCHEMA_SQL.to_string()
}
