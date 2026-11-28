//! Result model shared by all drivers.

use serde::Serialize;

/// One piece of a streamed query result.
#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Event {
    /// Starts a new result set.
    Columns { names: Vec<String> },
    /// A batch of rows. `None` is SQL NULL.
    Rows { rows: Vec<Vec<Option<String>>> },
    /// Ends a statement. `truncated` means rows beyond the limit were discarded.
    Done { affected: u64, truncated: bool },
}
