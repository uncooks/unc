use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hpke::{
    aead::ChaCha20Poly1305, kdf::HkdfSha256, kem::X25519HkdfSha256, Deserializable, Kem, OpModeR,
    OpModeS, Serializable,
};
use rand::{rngs::StdRng, SeedableRng};
use serde::{Deserialize, Deserializer, Serialize};
use zeroize::Zeroizing;

pub const SECRET_INFO: &[u8] = b"unc/sealed-secret/v2";
pub const RELEASE_INFO: &[u8] = b"unc/account-key-release/v1";
pub const POP_INFO: &[u8] = b"unc/admission-pop/v1";
type K = X25519HkdfSha256;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct SecretBinding {
    pub purpose: String,
    pub target: String,
    pub label: String,
}
impl SecretBinding {
    pub fn new(purpose: &str, target: &str, label: &str) -> Self {
        Self {
            purpose: purpose.into(),
            target: target.into(),
            label: label.into(),
        }
    }
    pub fn aad(&self, kid: &str) -> Result<Vec<u8>, String> {
        let mut aad = Vec::new();
        for part in [kid, &self.purpose, &self.target, &self.label] {
            let len = u32::try_from(part.len()).map_err(|_| "secret_binding_mismatch")?;
            aad.extend_from_slice(&len.to_be_bytes());
            aad.extend_from_slice(part.as_bytes());
        }
        Ok(aad)
    }
}

/// Exact stdio launch destination authenticated by sealed environment values.
pub fn mcp_stdio_target(command: crate::types::McpStdioCommand, package: &str) -> String {
    format!("mcp-stdio:{}:{package}", command.as_str())
}

/// Canonical destination URL with HTTP(S), or SSH when explicitly selected.
pub fn canonical_secret_url(value: &str, ssh: bool) -> Result<String, String> {
    let mut url = url::Url::parse(value).map_err(|_| "secret_binding_mismatch")?;
    let allowed = if ssh {
        url.scheme() == "ssh"
    } else {
        matches!(url.scheme(), "http" | "https")
    };
    if !allowed
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("secret_binding_mismatch".into());
    }
    if ssh {
        if url.host_str().is_some_and(|host| host.starts_with('[')) {
            return Err("secret_binding_mismatch".into());
        }
        // SSH is a non-special WHATWG scheme. HTTP host parsing supplies IDNA
        // and case folding for its host, matching the browser helper.
        let authority = &url[url::Position::BeforeHost..url::Position::AfterPort];
        let host = url::Url::parse(&format!("http://{authority}"))
            .map_err(|_| "secret_binding_mismatch")?;
        url.set_host(host.host_str())
            .map_err(|_| "secret_binding_mismatch")?;
        if url.port() == Some(22) {
            url.set_port(None).map_err(|_| "secret_binding_mismatch")?;
        }
    }
    Ok(url.to_string())
}
pub fn canonical_secret_origin(value: &str, ssh: bool) -> Result<String, String> {
    let url = url::Url::parse(&canonical_secret_url(value, ssh)?)
        .map_err(|_| "secret_binding_mismatch")?;
    Ok(format!(
        "{}://{}",
        url.scheme(),
        &url[url::Position::BeforeHost..url::Position::AfterPort]
    ))
}
/// GitHub's public HTTPS aliases share git-token credentials. Other origins
/// retain their scheme, host and port identity.
pub(crate) fn git_origin_host<'a>(scheme: &str, host: &'a str, port: Option<u16>) -> &'a str {
    if scheme == "https" && port == Some(443) && host == "www.github.com" {
        "github.com"
    } else {
        host
    }
}

pub fn same_git_origin(a: &str, b: &str) -> bool {
    fn normalized(value: &str) -> Option<String> {
        let origin = canonical_origin(value).ok()?;
        // Binding targets contain origins, with no path, query or userinfo.
        if origin != value {
            return None;
        }
        let mut url = url::Url::parse(&origin).ok()?;
        let host =
            git_origin_host(url.scheme(), url.host_str()?, url.port_or_known_default()).to_owned();
        url.set_host(Some(&host)).ok()?;
        Some(url.origin().ascii_serialization())
    }
    matches!((normalized(a), normalized(b)), (Some(a), Some(b)) if a == b)
}

/// Canonical HTTP(S) server URL, preserving the parsed path and query.
pub fn canonical_server_url(value: &str) -> Result<String, String> {
    canonical_secret_url(value, false)
}
pub fn canonical_origin(value: &str) -> Result<String, String> {
    canonical_secret_origin(value, false)
}
pub fn ssh_origin(repo_url: &str) -> Result<String, String> {
    canonical_server_url(repo_url)?;
    let endpoint =
        crate::repo::effective_git_endpoint(repo_url).map_err(|_| "secret_binding_mismatch")?;
    let ssh = crate::repo::https_to_ssh_url(&endpoint).map_err(|_| "secret_binding_mismatch")?;
    let host = ssh
        .strip_prefix("git@")
        .and_then(|s| s.split_once(':'))
        .map(|(host, _)| host)
        .ok_or("secret_binding_mismatch")?;
    Ok(format!("ssh://{host}"))
}

#[derive(Clone, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SealedEnvelope {
    pub v: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bind: Option<SecretBinding>,
    pub kid: String,
    pub enc: String,
    pub ct: String,
}
impl std::fmt::Debug for SealedEnvelope {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SealedEnvelope(<redacted>)")
    }
}
impl<'de> Deserialize<'de> for SealedEnvelope {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Raw {
            v: u8,
            #[serde(default)]
            bind: Option<SecretBinding>,
            kid: String,
            enc: String,
            ct: String,
        }
        let r = Raw::deserialize(d)?;
        if r.kid.is_empty()
            || decode(&r.enc).map_err(serde::de::Error::custom)?.len() != 32
            || decode(&r.ct).map_err(serde::de::Error::custom)?.len() < 16
        {
            return Err(serde::de::Error::custom("invalid sealed envelope"));
        }
        Ok(Self {
            v: r.v,
            bind: r.bind,
            kid: r.kid,
            enc: r.enc,
            ct: r.ct,
        })
    }
}
impl SealedEnvelope {
    pub fn validate_binding(&self, expected: &SecretBinding) -> Result<(), String> {
        let matches = self.bind.as_ref().is_some_and(|actual| {
            actual.purpose == expected.purpose
                && actual.label == expected.label
                && (actual.target == expected.target
                    || (actual.purpose == "git-token"
                        && same_git_origin(&actual.target, &expected.target)))
        });
        if self.v != 2 || !matches {
            return Err("secret_binding_mismatch".into());
        }
        Ok(())
    }
    pub fn seal(
        public: &[u8],
        kid: &str,
        plaintext: &[u8],
        bind: SecretBinding,
    ) -> Result<Self, String> {
        let (enc, ct) = seal(public, plaintext, SECRET_INFO, &bind.aad(kid)?)?;
        Ok(Self {
            v: 2,
            kid: kid.into(),
            enc,
            ct,
            bind: Some(bind),
        })
    }
}
pub fn encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}
pub fn decode(encoded: &str) -> Result<Vec<u8>, String> {
    let bytes = URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| "invalid base64url".to_string())?;
    if encode(&bytes) != encoded {
        return Err("invalid base64url".into());
    }
    Ok(bytes)
}
pub fn key_bytes(encoded: &str) -> Result<Zeroizing<[u8; 32]>, String> {
    let decoded = Zeroizing::new(decode(encoded)?);
    let mut key = Zeroizing::new([0; 32]);
    if decoded.len() != 32 {
        return Err("invalid key length".into());
    }
    key.copy_from_slice(&decoded);
    Ok(key)
}
pub fn generate_keypair() -> (Zeroizing<[u8; 32]>, [u8; 32]) {
    let (private, public) = K::gen_keypair(&mut StdRng::from_os_rng());
    let mut bytes = Zeroizing::new([0; 32]);
    private.write_exact(bytes.as_mut());
    (bytes, public.to_bytes().into())
}
pub fn public_key(private: &[u8]) -> Result<[u8; 32], String> {
    let key = <K as Kem>::PrivateKey::from_bytes(private)
        .map_err(|_| "invalid private key".to_string())?;
    Ok(K::sk_to_pk(&key).to_bytes().into())
}
pub fn open(
    private: &[u8],
    enc: &str,
    ct: &str,
    info: &[u8],
    aad: &[u8],
) -> Result<Zeroizing<Vec<u8>>, String> {
    let private = <K as Kem>::PrivateKey::from_bytes(private)
        .map_err(|_| "secret_unavailable".to_string())?;
    let enc = <K as Kem>::EncappedKey::from_bytes(&decode(enc)?)
        .map_err(|_| "secret_unavailable".to_string())?;
    let ct = decode(ct)?;
    let mut receiver = hpke::setup_receiver::<ChaCha20Poly1305, HkdfSha256, K>(
        &OpModeR::Base,
        &private,
        &enc,
        info,
    )
    .map_err(|_| "secret_unavailable".to_string())?;
    receiver
        .open(&ct, aad)
        .map(Zeroizing::new)
        .map_err(|_| "secret_unavailable".into())
}
/// Sealing uses public data only. Shared by fixtures and loopback brokers.
pub fn seal(
    public: &[u8],
    plaintext: &[u8],
    info: &[u8],
    aad: &[u8],
) -> Result<(String, String), String> {
    let public =
        <K as Kem>::PublicKey::from_bytes(public).map_err(|_| "invalid public key".to_string())?;
    let (enc, mut sender) = hpke::setup_sender::<ChaCha20Poly1305, HkdfSha256, K, _>(
        &OpModeS::Base,
        &public,
        info,
        &mut StdRng::from_os_rng(),
    )
    .map_err(|_| "HPKE setup failed".to_string())?;
    let ct = sender
        .seal(plaintext, aad)
        .map_err(|_| "HPKE seal failed".to_string())?;
    Ok((encode(&enc.to_bytes()), encode(&ct)))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn suite_roundtrip_and_authentication() {
        let (sk, pk) = generate_keypair();
        for value in ["", "秘密\nquote\"\\", &"a".repeat(65536)] {
            let (enc, ct) = seal(&pk, value.as_bytes(), SECRET_INFO, b"kid").unwrap();
            assert_eq!(
                &**open(&*sk, &enc, &ct, SECRET_INFO, b"kid").unwrap(),
                value.as_bytes()
            );
            assert!(open(&*sk, &enc, &ct, SECRET_INFO, b"other").is_err());
            assert!(open(&*sk, &enc, &ct, RELEASE_INFO, b"kid").is_err());
            let mut bytes = decode(&ct).unwrap();
            bytes[0] ^= 1;
            assert!(open(&*sk, &enc, &encode(&bytes), SECRET_INFO, b"kid").is_err());
        }
    }
    #[test]
    fn strict_envelope_decode() {
        for value in [
            serde_json::json!({"v":2,"kid":"","enc":encode(&[0;32]),"ct":encode(&[0;16])}),
            serde_json::json!({"v":2,"kid":"k","enc":format!("{}=",encode(&[0;32])),"ct":encode(&[0;16])}),
            serde_json::json!({"v":2,"kid":"k","enc":encode(&[0;31]),"ct":encode(&[0;16])}),
            serde_json::json!({"kid":"k","enc":encode(&[0;32]),"ct":encode(&[0;16])}),
            serde_json::json!("plaintext"),
        ] {
            assert!(serde_json::from_value::<SealedEnvelope>(value).is_err());
        }
    }
}

#[cfg(test)]
mod binding_tests {
    use super::*;

    #[test]
    fn aad_is_length_prefixed_utf8_and_unambiguous() {
        let binding = SecretBinding::new("p", "秘密", "");
        let aad = binding.aad("k").unwrap();
        assert_eq!(
            aad,
            [
                vec![0, 0, 0, 1, b'k', 0, 0, 0, 1, b'p', 0, 0, 0, 6],
                "秘密".as_bytes().to_vec(),
                vec![0; 4]
            ]
            .concat()
        );
        assert_ne!(
            SecretBinding::new("b\0c", "d", "").aad("a").unwrap(),
            SecretBinding::new("c", "d", "").aad("a\0b").unwrap()
        );
    }

    #[test]
    fn canonical_destinations() {
        assert_eq!(
            canonical_server_url("HTTPS://BÜCHER.example:443/a/../b?x=%2F").unwrap(),
            "https://xn--bcher-kva.example/b?x=%2F"
        );
        assert_eq!(
            canonical_origin("http://[2001:db8::1]:80/path").unwrap(),
            "http://[2001:db8::1]"
        );
        assert_eq!(
            ssh_origin("https://Example.com/owner/repo").unwrap(),
            "ssh://example.com"
        );
        for url in [
            "file:///tmp/repo",
            "https://user@example.com/",
            "https://example.com/#",
            "ssh://example.com/repo",
            "https://example.com:bad/",
        ] {
            assert!(canonical_server_url(url).is_err(), "{url}");
        }
    }

    #[test]
    fn github_alias_binding_opens_original_aad_and_rejects_tampering() {
        let (private, public) = generate_keypair();
        for (actual, expected) in [
            ("https://www.github.com", "https://github.com"),
            ("https://github.com", "https://www.github.com"),
        ] {
            let binding = SecretBinding::new("git-token", actual, "");
            let env = SealedEnvelope::seal(&public, "key", b"ghs_alias", binding.clone()).unwrap();
            env.validate_binding(&SecretBinding::new("git-token", expected, ""))
                .unwrap();
            assert_eq!(env.bind.as_ref().unwrap(), &binding);
            assert_eq!(
                &**open(
                    &*private,
                    &env.enc,
                    &env.ct,
                    SECRET_INFO,
                    &binding.aad("key").unwrap()
                )
                .unwrap(),
                b"ghs_alias"
            );
            let changed = SecretBinding::new("git-token", expected, "");
            assert!(open(
                &*private,
                &env.enc,
                &env.ct,
                SECRET_INFO,
                &changed.aad("key").unwrap()
            )
            .is_err());
            for other in [
                "http://github.com",
                "https://github.com:444",
                "https://evil.example",
                "ssh://github.com",
                "https://github.com/path",
                "https://www.example.com",
            ] {
                assert!(
                    env.validate_binding(&SecretBinding::new("git-token", other, ""))
                        .is_err(),
                    "{other}"
                );
            }
            assert!(env
                .validate_binding(&SecretBinding::new("git-token", expected, "label"))
                .is_err());
            for purpose in ["ssh-key", "mcp-bearer"] {
                let env = SealedEnvelope::seal(
                    &public,
                    "key",
                    b"secret",
                    SecretBinding::new(purpose, actual, ""),
                )
                .unwrap();
                assert!(env
                    .validate_binding(&SecretBinding::new(purpose, expected, ""))
                    .is_err());
            }
        }
    }

    #[test]
    fn v2_binding_is_authenticated() {
        let (private, public) = generate_keypair();
        let mut env = SealedEnvelope::seal(
            &public,
            "key",
            b"secret",
            SecretBinding::new("runtime-env", "", "API_KEY"),
        )
        .unwrap();
        for field in ["purpose", "target", "label"] {
            let mut binding = env.bind.clone().unwrap();
            match field {
                "purpose" => binding.purpose.push('!'),
                "target" => binding.target.push('!'),
                _ => binding.label.push('!'),
            }
            assert!(open(
                &*private,
                &env.enc,
                &env.ct,
                SECRET_INFO,
                &binding.aad(&env.kid).unwrap()
            )
            .is_err());
        }
        env.v = 1;
        assert_eq!(
            env.validate_binding(env.bind.as_ref().unwrap())
                .unwrap_err(),
            "secret_binding_mismatch"
        );
    }
}
