//! Byte streams to a database: TCP carried over a WebSocket to the bridge, with optional TLS
//! terminated here in the browser. The bridge sends one text message, `ok`, once the TCP
//! connection is open. After that every binary message is raw bytes.

mod tls;
mod ws;

use std::io;
use std::pin::Pin;
use std::task::{Context, Poll};

use dbu_core::Options;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

pub use tls::Tls;
pub use tokio::io::{AsyncReadExt, AsyncWriteExt};
pub use ws::WsStream;

/// `None` when TLS is switched off.
pub fn tls_for(o: &Options) -> Result<Option<Tls>, String> {
    let set = |v: &Option<String>| v.as_deref().map(str::trim).filter(|v| !v.is_empty()).map(str::to_string);
    let identity = match (set(&o.client_cert_pem), set(&o.client_key_pem)) {
        (None, None) => None,
        (Some(cert), Some(key)) => Some((cert, key)),
        _ => return Err("a client certificate needs both the certificate and its private key".into()),
    };
    // A client certificate proves who we are; it must not be offered to an unverified server.
    if identity.is_some() && o.tls != "verify" {
        return Err("client certificates need TLS set to Verify".into());
    }
    let name = set(&o.tls_server_name).unwrap_or_else(|| o.host.clone());
    let identity = identity.as_ref().map(|(c, k)| (c.as_str(), k.as_str()));
    match o.tls.as_str() {
        "disable" => Ok(None),
        "verify" => Tls::new(&name, true, set(&o.ca_pem).as_deref(), identity).map(Some),
        "no-verify" => Tls::new(&name, false, None, None).map(Some),
        other => Err(format!("unknown TLS mode: {other}")),
    }
}

pub enum Stream {
    Plain(WsStream),
    Secure(Box<tokio_rustls::client::TlsStream<WsStream>>),
}

impl Stream {
    /// Opens a connection through the bridge, without TLS.
    pub async fn plain(o: &Options) -> Result<Stream, String> {
        WsStream::connect(&o.bridge_url, &o.token).await.map(Stream::Plain).map_err(|e| e.to_string())
    }

    /// Opens a connection that starts with TLS, if the options ask for it.
    pub async fn open(o: &Options) -> Result<Stream, String> {
        let stream = Stream::plain(o).await?;
        match tls_for(o)? {
            Some(tls) => stream.upgrade(&tls).await,
            None => Ok(stream),
        }
    }

    /// Starts TLS on a plain stream, for protocols that negotiate it first.
    pub async fn upgrade(self, tls: &Tls) -> Result<Stream, String> {
        match self {
            Stream::Plain(ws) => tls.handshake(ws).await.map(|s| Stream::Secure(Box::new(s))).map_err(|e| e.to_string()),
            secure => Ok(secure),
        }
    }

    pub fn is_secure(&self) -> bool {
        matches!(self, Stream::Secure(_))
    }
}

macro_rules! delegate {
    ($self:ident, $method:ident, $($arg:expr),*) => {
        match $self.get_mut() {
            Stream::Plain(s) => Pin::new(s).$method($($arg),*),
            Stream::Secure(s) => Pin::new(s).$method($($arg),*),
        }
    };
}

impl AsyncRead for Stream {
    fn poll_read(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        delegate!(self, poll_read, cx, buf)
    }
}

impl AsyncWrite for Stream {
    fn poll_write(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        delegate!(self, poll_write, cx, buf)
    }
    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        delegate!(self, poll_flush, cx)
    }
    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        delegate!(self, poll_shutdown, cx)
    }
}
