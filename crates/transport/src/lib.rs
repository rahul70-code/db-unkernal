//! A byte stream to a TCP target, carried over a WebSocket to the bridge.
//!
//! The bridge sends one text message, `ok`, once the TCP connection is open.
//! After that every binary message is raw bytes. Failures arrive as a close reason.

use std::io;
use std::pin::Pin;
use std::task::{Context, Poll};

use futures_channel::{mpsc, oneshot};
use futures_core::Stream;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use wasm_bindgen::{prelude::*, JsCast};
use web_sys::{BinaryType, CloseEvent, MessageEvent, WebSocket};

pub struct WsStream {
    ws: WebSocket,
    incoming: mpsc::UnboundedReceiver<Vec<u8>>,
    pending: Vec<u8>,
    offset: usize,
    // Kept alive for as long as the socket can call them.
    _on_message: Closure<dyn FnMut(MessageEvent)>,
    _on_close: Closure<dyn FnMut(CloseEvent)>,
}

impl WsStream {
    pub async fn connect(url: &str, token: &str) -> io::Result<Self> {
        let protocols = js_sys::Array::of2(&"dbu.v1".into(), &format!("token.{token}").into());
        let ws = WebSocket::new_with_str_sequence(url, &protocols)
            .map_err(|_| io::Error::other("invalid bridge address or token"))?;
        ws.set_binary_type(BinaryType::Arraybuffer);

        let (data_tx, incoming) = mpsc::unbounded::<Vec<u8>>();
        let (ready_tx, ready_rx) = oneshot::channel::<Result<(), String>>();
        let ready = std::rc::Rc::new(std::cell::RefCell::new(Some(ready_tx)));

        let ready_msg = ready.clone();
        let tx = data_tx.clone();
        let on_message = Closure::<dyn FnMut(MessageEvent)>::new(move |e: MessageEvent| {
            if let Ok(buf) = e.data().dyn_into::<js_sys::ArrayBuffer>() {
                let _ = tx.unbounded_send(js_sys::Uint8Array::new(&buf).to_vec());
            } else if let Some(tx) = ready_msg.borrow_mut().take() {
                let _ = tx.send(Ok(()));
            }
        });
        let on_close = Closure::<dyn FnMut(CloseEvent)>::new(move |e: CloseEvent| {
            if let Some(tx) = ready.borrow_mut().take() {
                let reason = e.reason();
                let _ = tx.send(Err(if reason.is_empty() {
                    "bridge refused the connection (is it running, and is the token current?)".into()
                } else {
                    reason
                }));
            }
            data_tx.close_channel();
        });
        ws.set_onmessage(Some(on_message.as_ref().unchecked_ref()));
        ws.set_onclose(Some(on_close.as_ref().unchecked_ref()));

        let stream = Self {
            ws,
            incoming,
            pending: Vec::new(),
            offset: 0,
            _on_message: on_message,
            _on_close: on_close,
        };
        match ready_rx.await {
            Ok(Ok(())) => Ok(stream),
            Ok(Err(reason)) => Err(io::Error::other(reason)),
            Err(_) => Err(io::Error::other("connection closed")),
        }
    }
}

impl Drop for WsStream {
    fn drop(&mut self) {
        // Detach first: the closures are freed with this struct.
        self.ws.set_onmessage(None);
        self.ws.set_onclose(None);
        let _ = self.ws.close();
    }
}

impl AsyncRead for WsStream {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        while self.offset == self.pending.len() {
            match Pin::new(&mut self.incoming).poll_next(cx) {
                Poll::Ready(Some(data)) => {
                    self.pending = data;
                    self.offset = 0;
                }
                Poll::Ready(None) => return Poll::Ready(Ok(())), // EOF
                Poll::Pending => return Poll::Pending,
            }
        }
        let n = buf.remaining().min(self.pending.len() - self.offset);
        let start = self.offset;
        buf.put_slice(&self.pending[start..start + n]);
        self.offset += n;
        Poll::Ready(Ok(()))
    }
}

impl AsyncWrite for WsStream {
    fn poll_write(self: Pin<&mut Self>, _: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        if self.ws.ready_state() != WebSocket::OPEN {
            return Poll::Ready(Err(io::ErrorKind::BrokenPipe.into()));
        }
        Poll::Ready(
            self.ws
                .send_with_u8_array(buf)
                .map(|()| buf.len())
                .map_err(|_| io::Error::other("websocket send failed")),
        )
    }
    fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }
    fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
        let _ = self.ws.close();
        Poll::Ready(Ok(()))
    }
}
