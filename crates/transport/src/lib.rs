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
    match o.tls.as_str() {
        "disable" => Ok(None),
        "verify" => Tls::new(&o.host, true, o.ca_pem.as_deref()).map(Some),
        "no-verify" => Tls::new(&o.host, false, None).map(Some),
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
