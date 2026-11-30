//! TLS inside the browser. The bridge only ever sees ciphertext.

use std::io;
use std::sync::Arc;

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{ring, CryptoProvider};
use rustls::{ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme};
use rustls_pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use tokio_rustls::{client, TlsConnector};

use crate::WsStream;

#[derive(Clone)]
pub struct Tls {
    config: Arc<ClientConfig>,
    host: String,
}

impl Tls {
    /// `ca_pem` replaces the public roots. `verify = false` accepts any certificate.
    /// `identity` is a client certificate chain and its private key, both PEM.
    pub fn new(host: &str, verify: bool, ca_pem: Option<&str>, identity: Option<(&str, &str)>) -> Result<Self, String> {
        let provider = Arc::new(ring::default_provider());
        let builder = ClientConfig::builder_with_provider(provider.clone())
            .with_safe_default_protocol_versions()
            .map_err(|e| e.to_string())?;
        let config = if !verify {
            builder
                .dangerous()
                .with_custom_certificate_verifier(Arc::new(NoVerify(provider)))
                .with_no_client_auth()
        } else {
            let mut roots = RootCertStore::empty();
            match ca_pem {
                Some(pem) => {
                    for cert in CertificateDer::pem_slice_iter(pem.as_bytes()) {
                        let cert = cert.map_err(|e| format!("invalid CA certificate: {e}"))?;
                        roots.add(cert).map_err(|e| format!("invalid CA certificate: {e}"))?;
                    }
                }
                None => roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned()),
            }
            let builder = builder.with_root_certificates(roots);
            match identity {
                None => builder.with_no_client_auth(),
                Some((cert, key)) => {
                    let chain = CertificateDer::pem_slice_iter(cert.as_bytes())
                        .collect::<Result<Vec<_>, _>>()
                        .map_err(|e| format!("invalid client certificate: {e}"))?;
                    if chain.is_empty() {
                        return Err("the client certificate is not a PEM certificate".into());
                    }
                    if key.contains("ENCRYPTED") {
                        return Err("the private key is protected by a passphrase; provide an unencrypted PEM key".into());
                    }
                    let key = PrivateKeyDer::from_pem_slice(key.as_bytes())
                        .map_err(|e| format!("invalid private key: {e}"))?;
                    builder
                        .with_client_auth_cert(chain, key)
                        .map_err(|e| format!("the certificate and key cannot be used: {e}"))?
                }
            }
        };
        Ok(Self { config: Arc::new(config), host: host.to_string() })
    }
}

impl Tls {
    pub async fn handshake(&self, stream: WsStream) -> io::Result<client::TlsStream<WsStream>> {
        let name = ServerName::try_from(self.host.clone()).map_err(io::Error::other)?;
        TlsConnector::from(self.config.clone()).connect(name, stream).await
    }
}

#[derive(Debug)]
struct NoVerify(Arc<CryptoProvider>);

impl ServerCertVerifier for NoVerify {
    fn verify_server_cert(
        &self,
        _: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }
    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}
