//! Turns shell-like text into a database command. Arguments are strict JSON.
//!
//! `db.users.find({"age": {"$gt": 3}}, {"name": 1}).sort({"age": -1}).limit(5)`
//! or a command document such as `{"ping": 1}`.

use serde_json::{json, Map, Value};

#[derive(Debug)]
pub struct Parsed {
    pub command: Value,
    /// Whether the command only reads.
    pub reads: bool,
}

const READ_COMMANDS: &[&str] = &[
    "aggregate", "buildInfo", "collStats", "connectionStatus", "count", "dbStats", "distinct", "find", "listCollections",
    "listDatabases", "listIndexes", "ping", "serverStatus",
];

/// Splits `a, b` at the top level, respecting brackets and strings.
fn arguments(text: &str) -> Result<(Vec<Value>, usize), String> {
    let (mut depth, mut in_string, mut escaped, mut start) = (0i32, false, false, 0);
    let mut parts = Vec::new();
    for (i, c) in text.char_indices() {
        if in_string {
            match c {
                _ if escaped => escaped = false,
                '\\' => escaped = true,
                '"' => in_string = false,
                _ => {}
            }
            continue;
        }
        match c {
            '"' => in_string = true,
            '{' | '[' | '(' => depth += 1,
            '}' | ']' => depth -= 1,
            ')' if depth > 0 => depth -= 1,
            ')' => {
                parts.push(&text[start..i]);
                let values = parts
                    .iter()
                    .map(|p| p.trim())
                    .filter(|p| !p.is_empty())
                    .map(|p| serde_json::from_str(p).map_err(|e| format!("arguments must be strict JSON ({e}): {p}")))
                    .collect::<Result<_, _>>()?;
                return Ok((values, i + 1));
            }
            ',' if depth == 0 => {
                parts.push(&text[start..i]);
                start = i + 1;
            }
            _ => {}
        }
    }
    Err("missing ')'".into())
}

fn writes_in_pipeline(pipeline: &Value) -> bool {
    pipeline.as_array().is_some_and(|stages| stages.iter().any(|s| s.get("$out").is_some() || s.get("$merge").is_some()))
}

fn reads(command: &Value) -> bool {
    let name = command.as_object().and_then(|m| m.keys().next()).map(String::as_str).unwrap_or("");
    READ_COMMANDS.contains(&name) && !command.get("pipeline").is_some_and(writes_in_pipeline)
}

pub fn parse(text: &str) -> Result<Parsed, String> {
    let text = text.trim().trim_end_matches(';').trim();
    let command = if text.starts_with('{') {
        serde_json::from_str(text).map_err(|e| format!("invalid command JSON: {e}"))?
    } else {
        shell(text)?
    };
    Ok(Parsed { reads: reads(&command), command })
}

fn shell(text: &str) -> Result<Value, String> {
    const HELP: &str = "write db.<collection>.<method>(…) or a command document like {\"ping\": 1}";
    let rest = text.strip_prefix("db.").ok_or(HELP)?;
    let open = rest.find('(').ok_or(HELP)?;
    let (collection, method) = rest[..open].rsplit_once('.').ok_or(HELP)?;
    let (args, used) = arguments(&rest[open + 1..])?;
    let mut tail = rest[open + 1 + used..].trim();

    let object = |i: usize| args.get(i).cloned().unwrap_or_else(|| json!({}));
    let array = |i: usize| args.get(i).filter(|a| a.is_array()).cloned().ok_or("expected a JSON array");
    let mut command = Map::new();
    let mut put = |key: &str, value: Value| command.insert(key.to_string(), value);
    match method {
        "find" | "findOne" => {
            put("find", json!(collection));
            put("filter", object(0));
            if let Some(projection) = args.get(1) {
                put("projection", projection.clone());
            }
            if method == "findOne" {
                put("limit", json!(1));
            }
        }
        "aggregate" => {
            put("aggregate", json!(collection));
            put("pipeline", array(0)?);
            put("cursor", json!({}));
        }
        "countDocuments" => {
            put("aggregate", json!(collection));
            put("pipeline", json!([{"$match": object(0)}, {"$count": "count"}]));
            put("cursor", json!({}));
        }
        "distinct" => {
            put("distinct", json!(collection));
            put("key", object(0));
            put("query", object(1));
        }
        "insertOne" => {
            put("insert", json!(collection));
            put("documents", json!([object(0)]));
        }
        "insertMany" => {
            put("insert", json!(collection));
            put("documents", array(0)?);
        }
        "updateOne" | "updateMany" => {
            if args.len() < 2 {
                return Err("update needs a filter and a change".into());
            }
            put("update", json!(collection));
            put("updates", json!([{"q": object(0), "u": object(1), "multi": method == "updateMany"}]));
        }
        "deleteOne" | "deleteMany" => {
            if args.is_empty() {
                return Err("delete needs a filter; use {} to match everything".into());
            }
            put("delete", json!(collection));
            put("deletes", json!([{"q": object(0), "limit": i32::from(method == "deleteOne")}]));
        }
        "createIndex" => {
            let key = object(0);
            let name = key.as_object().map(|m| m.keys().cloned().collect::<Vec<_>>().join("_")).unwrap_or_default();
            put("createIndexes", json!(collection));
            put("indexes", json!([{"key": key, "name": name}]));
        }
        "drop" => {
            put("drop", json!(collection));
        }
        other => return Err(format!("unsupported method: {other}")),
    }

    while !tail.is_empty() {
        let next = tail.strip_prefix('.').ok_or("unexpected text after ')'")?;
        let open = next.find('(').ok_or("unexpected text after ')'")?;
        let (args, used) = arguments(&next[open + 1..])?;
        let modifier = &next[..open];
        if !command.contains_key("find") || !matches!(modifier, "sort" | "limit" | "skip") {
            return Err(format!("unsupported: .{modifier}()"));
        }
        command.insert(modifier.to_string(), args.into_iter().next().ok_or("missing value")?);
        tail = next[open + 1 + used..].trim();
    }
    Ok(Value::Object(command))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_syntax() {
        let p = parse(r#"db.system.users.find({"a": ")"}, {"a": 1}).sort({"a": -1}).limit(5);"#).unwrap();
        assert_eq!(p.command, json!({"find": "system.users", "filter": {"a": ")"}, "projection": {"a": 1}, "sort": {"a": -1}, "limit": 5}));
        assert!(p.reads);
        assert!(!parse(r#"db.t.deleteMany({})"#).unwrap().reads);
        assert!(!parse(r#"db.t.aggregate([{"$out": "x"}])"#).unwrap().reads);
        assert!(!parse(r#"{"dropDatabase": 1}"#).unwrap().reads);
        assert!(parse("db.t.deleteMany()").is_err());
        assert!(parse("db.t.find({a: 1})").is_err());
    }
}
