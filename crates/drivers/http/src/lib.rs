//! Vector databases with a REST API (built around Qdrant). Input is a request:
//! a line such as `POST /collections/items/points/search`, then an optional JSON body.

use dbu_core::{emit_documents, Driver, Emit, Field, Options, Result};
use dbu_transport::{AsyncReadExt, AsyncWriteExt, Stream};
use futures_util::lock::Mutex;
use serde_json::{json, Value};

const MAX_RESPONSE: usize = 64 * 1024 * 1024;

#[derive(Debug, PartialEq)]
pub struct Request {
    method: String,
    path: String,
    body: String,
}

pub fn parse_request(text: &str) -> Result<Request> {
    let text = text.trim();
    let (line, body) = text.split_once('\n').unwrap_or((text, ""));
    let (method, path) = line.trim().split_once(char::is_whitespace).ok_or("write a request such as: GET /collections")?;
    let method = method.to_ascii_uppercase();
    let path = path.trim();
    if !["GET", "POST", "PUT", "PATCH", "DELETE"].contains(&method.as_str()) {
        return Err(format!("unsupported method: {method}"));
    }
    // Spaces or control characters would let a path add its own headers.
    if !path.starts_with('/') || path.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("the path must start with / and contain no spaces".into());
    }
    let body = body.trim();
    if !body.is_empty() {
        serde_json::from_str::<Value>(body).map_err(|e| format!("the body is not valid JSON: {e}"))?;
    }
    Ok(Request { method, path: path.into(), body: body.into() })
}

/// Requests that cannot change data.
fn reads(request: &Request) -> bool {
    if request.method == "GET" {
        return true;
    }
    let path = request.path.split('?').next().unwrap_or("");
    request.method == "POST"
        && ["/points", "/points/scroll", "/points/search", "/points/query", "/points/count", "/points/recommend"]
            .iter()
            .any(|suffix| path.starts_with("/collections/") && path.ends_with(suffix))
}

struct Wire {
    stream: Option<Stream>,
}

struct Response {
    status: u16,
    body: Vec<u8>,
    close: bool,
}

/// `None` until the buffer holds a whole response.
fn parse_response(buffer: &[u8], eof: bool) -> Result<Option<Response>> {
    let Some(head_end) = buffer.windows(4).position(|w| w == b"\r\n\r\n") else { return Ok(None) };
    let head = String::from_utf8_lossy(&buffer[..head_end]).to_ascii_lowercase();
    let status = head
        .strip_prefix("http/1.")
        .and_then(|rest| rest.split_whitespace().nth(1))
        .and_then(|code| code.parse().ok())
        .ok_or("not an HTTP server (check the port and TLS setting)")?;
    let header = |name: &str| head.lines().find_map(|l| l.strip_prefix(name)?.strip_prefix(':').map(str::trim));
    let close = header("connection") == Some("close");
    let rest = &buffer[head_end + 4..];
    let done = |body: Vec<u8>| Ok(Some(Response { status, body, close }));

    if header("transfer-encoding").is_some_and(|v| v.contains("chunked")) {
        let (mut body, mut at) = (Vec::new(), 0);
        loop {
            let Some(line) = rest[at..].windows(2).position(|w| w == b"\r\n") else { return Ok(None) };
            let size = std::str::from_utf8(&rest[at..at + line]).ok().and_then(|s| {
                usize::from_str_radix(s.split(';').next()?.trim(), 16).ok()
            });
            let size = size.filter(|&s| s <= MAX_RESPONSE).ok_or("malformed response")?;
            at += line + 2;
            if rest.len() < at + size + 2 {
                return Ok(None);
            }
            if size == 0 {
                return done(body);
            }
            body.extend_from_slice(&rest[at..at + size]);
            at += size + 2;
        }
    }
    match header("content-length").map(str::parse::<usize>) {
        Some(Ok(length)) if length <= MAX_RESPONSE => {
            if rest.len() < length {
                Ok(None)
            } else {
                done(rest[..length].to_vec())
            }
        }
        Some(_) => Err("the response is too large or malformed".into()),
        None if status == 204 || status == 304 => done(Vec::new()),
        None if eof => done(rest.to_vec()),
        None => Ok(None),
    }
}

pub struct Http {
    wire: Mutex<Wire>,
    options: Options,
}

impl Http {
    pub async fn connect(o: Options) -> Result<Self> {
        if o.password.chars().any(char::is_control) {
            return Err("the API key contains invalid characters".into());
        }
        let http = Self { wire: Mutex::new(Wire { stream: None }), options: o };
        http.send(&parse_request("GET /collections")?).await?;
        Ok(http)
    }

    async fn send(&self, request: &Request) -> Result<Value> {
        let o = &self.options;
        let mut head = format!(
            "{} {} HTTP/1.1\r\nHost: {}\r\nAccept: application/json\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
            request.method,
            request.path,
            o.host,
            request.body.len()
        );
        if !o.password.is_empty() {
            head.push_str(&format!("api-key: {0}\r\nAuthorization: Bearer {0}\r\n", o.password));
        }
        let message = format!("{head}\r\n{}", request.body);

        let mut wire = self.wire.lock().await;
        // A reused connection may have been closed by the server; only reads are retried.
        let mut retry = wire.stream.is_some() && request.method == "GET";
        let response = loop {
            let mut stream = match wire.stream.take() {
                Some(stream) => stream,
                None => Stream::open(o).await?,
            };
            match exchange(&mut stream, message.as_bytes()).await {
                Ok(response) => {
                    if !response.close {
                        wire.stream = Some(stream);
                    }
                    break response;
                }
                Err(_) if retry => retry = false,
                Err(e) => return Err(e),
            }
        };
        let text = String::from_utf8_lossy(&response.body);
        let value = serde_json::from_str(&text).unwrap_or_else(|_| Value::String(text.into_owned()));
        if !(200..300).contains(&response.status) {
            let detail = value.pointer("/status/error").or_else(|| value.get("error")).unwrap_or(&value);
            let detail = detail.as_str().map_or_else(|| detail.to_string(), str::to_string);
            return Err(format!("HTTP {}: {detail}", response.status));
        }
        Ok(value)
    }
}

async fn exchange(stream: &mut Stream, message: &[u8]) -> Result<Response> {
    let io = |e: std::io::Error| e.to_string();
    stream.write_all(message).await.map_err(io)?;
    stream.flush().await.map_err(io)?;
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    loop {
        let n = stream.read(&mut chunk).await.map_err(io)?;
        buffer.extend_from_slice(&chunk[..n]);
        if buffer.len() > MAX_RESPONSE {
            return Err("the response is too large".into());
        }
        if let Some(response) = parse_response(&buffer, n == 0)? {
            return Ok(response);
        }
        if n == 0 {
            return Err("the server closed the connection".into());
        }
    }
}

/// Finds the list inside a response so it can be shown as rows.
fn rows(value: &Value) -> Vec<Value> {
    let result = value.get("result").unwrap_or(value);
    for key in ["points", "collections", "objects", "classes"] {
        if let Some(list) = result.get(key).and_then(Value::as_array) {
            return list.clone();
        }
    }
    match result {
        Value::Array(list) => list.clone(),
        other => vec![other.clone()],
    }
}

impl Driver for Http {
    async fn query(&self, text: &str, limit: usize, emit: Emit<'_>) -> Result<()> {
        let request = parse_request(text)?;
        if self.options.read_only && !reads(&request) {
            return Err("read-only session: only GET and search requests are allowed".into());
        }
        let list = rows(&self.send(&request).await?);
        emit_documents(&list[..list.len().min(limit)], list.len() > limit, emit);
        Ok(())
    }

    async fn schema(&self) -> Result<Vec<Field>> {
        let list = rows(&self.send(&parse_request("GET /collections")?).await?);
        let mut fields = Vec::new();
        for name in list.iter().take(100).filter_map(|c| c.get("name")?.as_str()) {
            let safe = name.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c));
            let info = if safe { self.send(&parse_request(&format!("GET /collections/{name}"))?).await? } else { json!({}) };
            let vectors = info.pointer("/result/config/params/vectors").cloned().unwrap_or(Value::Null);
            let points = info.pointer("/result/points_count").and_then(Value::as_u64).unwrap_or(0);
            fields.push(Field::new(name, "points", points.to_string()));
            if let Some(size) = vectors.get("size") {
                let distance = vectors.get("distance").and_then(Value::as_str).unwrap_or("");
                fields.push(Field::new(name, "vector", format!("{size} {distance}")));
            }
        }
        Ok(fields)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_and_responses() {
        let r = parse_request("post /collections/a/points/search\n{\"limit\": 1}").unwrap();
        assert!(reads(&r));
        assert!(!reads(&parse_request("PUT /collections/a/points\n{}").unwrap()));
        assert!(!reads(&parse_request("POST /collections/a/points/delete\n{}").unwrap()));
        assert!(parse_request("GET /a HTTP/1.1\r\nX: y").is_err());

        let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n";
        assert_eq!(parse_response(chunked, false).unwrap().unwrap().body, b"abc");
        assert!(parse_response(&chunked[..chunked.len() - 6], false).unwrap().is_none());
        let sized = b"HTTP/1.1 404 Not Found\r\nContent-Length: 2\r\n\r\nhi";
        assert_eq!(parse_response(sized, false).unwrap().unwrap().status, 404);
    }
}
