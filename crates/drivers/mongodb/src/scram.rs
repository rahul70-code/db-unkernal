//! SCRAM-SHA-256 (RFC 7677), as MongoDB uses it.

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

fn hmac(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("any key length is valid");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

fn field<'a>(message: &'a str, key: &str) -> Result<&'a str, String> {
    message.split(',').find_map(|p| p.strip_prefix(key)).ok_or_else(|| "malformed login reply".into())
}

pub struct Client {
    nonce: String,
    first_bare: String,
}

pub struct Proof {
    pub message: String,
    server_signature: String,
}

impl Client {
    pub fn new(user: &str, nonce: String) -> Self {
        let user = user.replace('=', "=3D").replace(',', "=2C");
        Self { first_bare: format!("n={user},r={nonce}"), nonce }
    }

    pub fn first(&self) -> String {
        format!("n,,{}", self.first_bare)
    }

    pub fn proof(&self, password: &str, server_first: &str) -> Result<Proof, String> {
        let nonce = field(server_first, "r=")?;
        if !nonce.starts_with(&self.nonce) {
            return Err("the server's login reply does not match this attempt".into());
        }
        let salt = B64.decode(field(server_first, "s=")?).map_err(|_| "malformed login reply")?;
        let rounds: u32 = field(server_first, "i=")?.parse().map_err(|_| "malformed login reply")?;
        if !(4096..=10_000_000).contains(&rounds) {
            return Err("the server asked for an unsafe number of password rounds".into());
        }
        let mut salted = [0u8; 32];
        pbkdf2::pbkdf2_hmac::<Sha256>(password.as_bytes(), &salt, rounds, &mut salted);
        let client_key = hmac(&salted, b"Client Key");
        let without_proof = format!("c=biws,r={nonce}");
        let auth = format!("{},{server_first},{without_proof}", self.first_bare);
        let signature = hmac(&Sha256::digest(&client_key), auth.as_bytes());
        let proof: Vec<u8> = client_key.iter().zip(signature).map(|(a, b)| a ^ b).collect();
        Ok(Proof {
            message: format!("{without_proof},p={}", B64.encode(proof)),
            server_signature: B64.encode(hmac(&hmac(&salted, b"Server Key"), auth.as_bytes())),
        })
    }
}

impl Proof {
    /// Proves that the server also knows the password.
    pub fn verify(&self, server_final: &str) -> Result<(), String> {
        if field(server_final, "v=")? == self.server_signature {
            Ok(())
        } else {
            Err("the server failed to prove its identity".into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc_7677_example() {
        let client = Client::new("user", "rOprNGfwEbeRWgbNEkqO".into());
        let proof = client
            .proof("pencil", "r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096")
            .unwrap();
        assert!(proof.message.ends_with("p=dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ="));
        assert!(proof.verify("v=6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=").is_ok());
        assert!(proof.verify("v=AAAA").is_err());
    }
}
