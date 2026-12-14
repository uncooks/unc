use super::{
    attester::{Attester, SoftwareAttestation},
    envelope,
    key_store::AccountKeyStore,
    SecretString,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use zeroize::Zeroizing;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum HandshakeAdmission {
    Local {
        #[serde(
            rename = "admissionToken",
            serialize_with = "super::serialize_wire_secret"
        )]
        admission_token: SecretString,
        #[serde(rename = "runtimePublicKey")]
        runtime_public_key: String,
    },
    Trustee {
        #[serde(
            rename = "admissionToken",
            serialize_with = "super::serialize_wire_secret"
        )]
        admission_token: SecretString,
        #[serde(rename = "teePublicKey")]
        tee_public_key: serde_json::Value,
    },
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HandshakeAck {
    pub max_agent_file_bytes: u64,
    pub v: u8,
    pub kind: String,
    #[serde(deserialize_with = "canonical_connection_id")]
    pub connection_id: Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pop_challenge: Option<WrappedValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pop_challenge_jwe: Option<kbs_types::Response>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReleasedAccountKey {
    pub account_id: String,
    pub kid: String,
    pub status: KeyStatus,
    pub public_key: String,
    pub enc: String,
    pub ct: String,
}
impl std::fmt::Debug for ReleasedAccountKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ReleasedAccountKey(<redacted>)")
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum KeyStatus {
    Active,
    Retiring,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct WrappedValue {
    pub enc: String,
    pub ct: String,
}
impl std::fmt::Debug for WrappedValue {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("WrappedValue(<redacted>)")
    }
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdmissionProof {
    pub v: u8,
    pub kind: String,
    #[serde(deserialize_with = "canonical_connection_id")]
    pub connection_id: Uuid,
    #[serde(serialize_with = "super::serialize_wire_secret")]
    pub admission_token: SecretString,
    #[serde(serialize_with = "super::serialize_wire_secret")]
    pub pop: SecretString,
}

fn canonical_connection_id<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Uuid, D::Error> {
    let value = String::deserialize(deserializer)?;
    let id =
        Uuid::parse_str(&value).map_err(|_| serde::de::Error::custom("invalid connection ID"))?;
    if id.to_string() != value {
        return Err(serde::de::Error::custom("connection ID must be canonical"));
    }
    Ok(id)
}

pub trait KbsClient {
    fn runtime_public_key(&self) -> String;
    fn attest(&self) -> SoftwareAttestation;
    fn accept_ack(
        &self,
        connection_id: Uuid,
        ack: HandshakeAck,
        admission_token: SecretString,
    ) -> Result<AdmissionProof, String>;
}
/// Software-mode KBS messages travel over the authenticated control-plane socket.
pub struct ControlPlaneKbs {
    private: Zeroizing<[u8; 32]>,
    public: [u8; 32],
    attester: Box<dyn Attester>,
}
impl ControlPlaneKbs {
    pub fn new(attester: Box<dyn Attester>) -> Self {
        let (private, public) = envelope::generate_keypair();
        Self {
            private,
            public,
            attester,
        }
    }
    pub fn from_private_key(
        private: Zeroizing<[u8; 32]>,
        attester: Box<dyn Attester>,
    ) -> Result<Self, String> {
        let public = envelope::public_key(&*private)?;
        Ok(Self {
            private,
            public,
            attester,
        })
    }
}
impl KbsClient for ControlPlaneKbs {
    fn runtime_public_key(&self) -> String {
        envelope::encode(&self.public)
    }
    fn attest(&self) -> SoftwareAttestation {
        self.attester.attest(&self.runtime_public_key(), &[])
    }
    fn accept_ack(
        &self,
        connection_id: Uuid,
        ack: HandshakeAck,
        admission_token: SecretString,
    ) -> Result<AdmissionProof, String> {
        if ack.v != crate::wire::PROTOCOL_VERSION
            || ack.kind != "handshakeAck"
            || ack.connection_id != connection_id
        {
            return Err("invalid handshake acknowledgement".into());
        }
        if ack.pop_challenge_jwe.is_some() {
            return Err("unexpected Trustee challenge".into());
        }
        let wrapped = ack.pop_challenge.ok_or("missing local challenge")?;
        let challenge = envelope::open(
            &*self.private,
            &wrapped.enc,
            &wrapped.ct,
            envelope::POP_INFO,
            connection_id.to_string().as_bytes(),
        )?;
        if challenge.len() != 32 {
            return Err("invalid proof challenge length".into());
        }
        Ok(AdmissionProof {
            v: crate::wire::PROTOCOL_VERSION,
            kind: "admissionProof".into(),
            connection_id,
            admission_token,
            pop: envelope::encode(&challenge).into(),
        })
    }
}

pub fn insert_release(
    runtime_private: &[u8; 32],
    release: ReleasedAccountKey,
    store: &mut AccountKeyStore,
) -> Result<(), String> {
    if release.account_id.is_empty() || release.kid.is_empty() {
        return Err("invalid released key metadata".into());
    }
    let public = envelope::key_bytes(&release.public_key)?;
    let raw = envelope::open(
        runtime_private,
        &release.enc,
        &release.ct,
        envelope::RELEASE_INFO,
        release.kid.as_bytes(),
    )?;
    if raw.len() != 32 {
        return Err("invalid released key length".into());
    }
    let mut private = Zeroizing::new([0; 32]);
    private.copy_from_slice(&raw);
    if envelope::public_key(&*private)? != *public {
        return Err("released key pair mismatch".into());
    }
    store.insert_released(release.account_id, release.kid, release.status, private)?;
    Ok(())
}

pub fn validate_endpoint(control_plane: &url::Url, kbs: Option<&url::Url>) -> Result<(), String> {
    super::bootstrap::ConnectTarget::new(control_plane.as_str(), "validation".into(), kbs.cloned())
        .map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn acknowledgement_proof_is_connection_bound() {
        let (private, public) = envelope::generate_keypair();
        let broker = ControlPlaneKbs::from_private_key(
            private,
            Box::new(super::super::attester::SoftwareAttester::new("api".into())),
        )
        .unwrap();
        let id = Uuid::new_v4();
        let (enc, ct) = envelope::seal(
            &public,
            &[7; 32],
            envelope::POP_INFO,
            id.to_string().as_bytes(),
        )
        .unwrap();
        let ack = HandshakeAck {
            v: crate::wire::PROTOCOL_VERSION,
            kind: "handshakeAck".into(),
            connection_id: id,
            max_agent_file_bytes: 1024,
            pop_challenge: Some(WrappedValue { enc, ct }),
            pop_challenge_jwe: None,
        };
        let proof = broker.accept_ack(id, ack, "held-token".into()).unwrap();
        assert_eq!(proof.admission_token.as_str(), "held-token");
        assert_eq!(proof.pop.as_str(), envelope::encode(&[7; 32]));
    }
    #[test]
    fn admission_wire_fixtures_round_trip() {
        let ack: serde_json::Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/protocol_handshake_ack.json"
        ))
        .unwrap();
        let proof: serde_json::Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/protocol_admission_proof.json"
        ))
        .unwrap();
        assert_eq!(
            serde_json::to_value(serde_json::from_value::<HandshakeAck>(ack.clone()).unwrap())
                .unwrap(),
            ack
        );
        assert_eq!(
            serde_json::to_value(serde_json::from_value::<AdmissionProof>(proof.clone()).unwrap())
                .unwrap(),
            proof
        );
    }
}

pub fn trustee_proof(
    connection_id: Uuid,
    ack: HandshakeAck,
    admission_token: SecretString,
    key: &kbs_protocol::TeeKeyPair,
) -> Result<AdmissionProof, String> {
    if ack.v != crate::wire::PROTOCOL_VERSION
        || ack.kind != "handshakeAck"
        || ack.connection_id != connection_id
        || ack.pop_challenge.is_some()
    {
        return Err("invalid Trustee acknowledgement".into());
    }
    let response = ack.pop_challenge_jwe.ok_or("missing Trustee challenge")?;
    if response.protected.alg != "ECDH-ES+A256KW"
        || response.protected.enc != "A256GCM"
        || response.aad.is_some()
        || response.iv.len() != 12
        || response.tag.len() != 16
        || response.encrypted_key.len() != 40
        || response.protected.other_fields.keys().any(|k| k != "epk")
    {
        return Err("invalid Trustee JWE".into());
    }
    let challenge = zeroize::Zeroizing::new(
        key.decrypt_response(response)
            .map_err(|_| "invalid Trustee challenge")?,
    );
    if challenge.len() != 32 {
        return Err("invalid proof challenge length".into());
    }
    Ok(AdmissionProof {
        v: crate::wire::PROTOCOL_VERSION,
        kind: "admissionProof".into(),
        connection_id,
        admission_token,
        pop: envelope::encode(&challenge).into(),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenRefresh {
    pub v: u8,
    pub kind: &'static str,
    #[serde(serialize_with = "super::serialize_wire_secret")]
    pub admission_token: SecretString,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TokenRefreshAck {
    pub v: u8,
    pub kind: String,
    pub exp: u64,
}

/// The only private-key resource locations accepted from an account index.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AccountKeySlot {
    Current,
    Next,
}
impl AccountKeySlot {
    pub fn tag(self) -> &'static str {
        match self {
            Self::Current => "current",
            Self::Next => "next",
        }
    }
    pub fn other(self) -> Self {
        match self {
            Self::Current => Self::Next,
            Self::Next => Self::Current,
        }
    }
}
/// Exact integers that can also be represented by JSON consumers.
pub const ACCOUNT_KEY_MAX_ORDINAL: u64 = (1 << 53) - 1;
pub const ACCOUNT_KEY_RESOURCE_LIMIT: usize = 64 * 1024;
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccountKeyIndexEntry {
    pub slot: AccountKeySlot,
    pub kid: String,
    pub generation: u64,
}
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccountKeyIndex {
    pub v: u8,
    pub account_id: String,
    pub revision: u64,
    pub generations: Vec<AccountKeyIndexEntry>,
}
impl AccountKeyIndex {
    pub fn validate(&self, account: &str) -> Result<(), &'static str> {
        if self.v != 1
            || self.account_id != account
            || !(1..=ACCOUNT_KEY_MAX_ORDINAL).contains(&self.revision)
            || !(1..=2).contains(&self.generations.len())
        {
            return Err("invalid account key index");
        }
        let mut slots = std::collections::HashSet::new();
        let mut kids = std::collections::HashSet::new();
        let mut generations = std::collections::HashSet::new();
        for entry in &self.generations {
            if entry.kid.is_empty()
                || entry.kid.len() > 128
                || !(1..=ACCOUNT_KEY_MAX_ORDINAL).contains(&entry.generation)
                || !slots.insert(entry.slot)
                || !kids.insert(&entry.kid)
                || !generations.insert(entry.generation)
            {
                return Err("invalid account key index entry");
            }
        }
        Ok(())
    }
    pub fn parse(bytes: &[u8], account: &str) -> Result<Self, &'static str> {
        if bytes.len() > ACCOUNT_KEY_RESOURCE_LIMIT {
            return Err("account key index too large");
        }
        let index: Self = serde_json::from_slice(bytes).map_err(|_| "invalid account key index")?;
        index.validate(account)?;
        Ok(index)
    }
}
