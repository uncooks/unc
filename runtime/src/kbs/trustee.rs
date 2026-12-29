//! Trustee RCAR sessions and zeroizing, process-owned re-attestation material.
use super::{
    bootstrap::{Admission, AdmissionMode, ConnectTarget, FetchError},
    client::{AccountKeyIndex, AccountKeySlot, KeyStatus, ACCOUNT_KEY_RESOURCE_LIMIT},
    envelope,
    key_store::AccountKeyStore,
    launch_statement::{LaunchStatementEvidence, SignerStatus},
    SecretString,
};
use kbs_protocol::{keypair::TeeKeyPair, KbsClientBuilder, KbsClientCapabilities};
use serde::Deserialize;
use serde_json::Value;
use tracing::instrument::WithSubscriber;

#[derive(Clone)]
pub struct TrusteeIdentity {
    pub tee_key_pem: SecretString,
    pub init_data: SecretString,
    pub kbs_url: url::Url,
}
impl TrusteeIdentity {
    pub fn new(init_data: SecretString) -> Result<Self, FetchError> {
        let data = init_claims(&init_data)?;
        let url = data.get("unc.kbs_url").ok_or(FetchError::Fatal)?;
        let kbs_url = url::Url::parse(url).map_err(|_| FetchError::Fatal)?;
        if !matches!(kbs_url.scheme(), "http" | "https")
            || kbs_url.host_str().is_none()
            || !kbs_url.username().is_empty()
            || kbs_url.password().is_some()
            || kbs_url.query().is_some()
            || kbs_url.fragment().is_some()
        {
            return Err(FetchError::Fatal);
        }
        let tee_key_pem = TeeKeyPair::new()
            .and_then(|key| key.to_pem())
            .map_err(|_| FetchError::Fatal)?
            .as_str()
            .into();
        Ok(Self {
            tee_key_pem,
            init_data,
            kbs_url,
        })
    }
    pub fn key(&self) -> Result<TeeKeyPair, FetchError> {
        TeeKeyPair::from_pem(&self.tee_key_pem).map_err(|_| FetchError::Fatal)
    }
    pub fn public_key(&self) -> Result<Value, FetchError> {
        let mut jwk =
            serde_json::to_value(self.key()?.export_pubkey().map_err(|_| FetchError::Fatal)?)
                .map_err(|_| FetchError::Fatal)?;
        jwk.as_object_mut().ok_or(FetchError::Fatal)?.remove("alg");
        if jwk["kty"] != "EC" || jwk["crv"] != "P-256" {
            return Err(FetchError::Fatal);
        }
        Ok(jwk)
    }
}
pub fn init_claims(text: &str) -> Result<std::collections::HashMap<String, String>, FetchError> {
    #[derive(Deserialize)]
    struct Init {
        version: String,
        algorithm: String,
        data: std::collections::HashMap<String, String>,
    }
    if text.len() > 8192 {
        return Err(FetchError::Fatal);
    }
    let init: Init = toml::from_str(text).map_err(|_| FetchError::Fatal)?;
    if init.version != "0.1.0"
        || init.algorithm != "sha256"
        || init.data.len() != 5
        || [
            "unc.account",
            "unc.runtime_id",
            "unc.runtime_image",
            "unc.toolchain",
            "unc.kbs_url",
        ]
        .iter()
        .any(|key| init.data.get(*key).is_none_or(|v| v.is_empty()))
    {
        return Err(FetchError::Fatal);
    }
    Ok(init.data)
}
async fn client(
    target: &ConnectTarget,
    api_key: &SecretString,
    identity: &TrusteeIdentity,
) -> Result<
    (
        kbs_protocol::client::KbsClient<Box<dyn kbs_protocol::evidence_provider::EvidenceProvider>>,
        SignerStatus,
    ),
    FetchError,
> {
    let status = SignerStatus::default();
    let evidence = LaunchStatementEvidence::new(
        target,
        api_key.clone(),
        identity.init_data.clone(),
        identity.public_key()?,
        status.clone(),
    )?;
    let client =
        KbsClientBuilder::with_evidence_provider(Box::new(evidence), identity.kbs_url.as_str())
            .add_initdata(identity.init_data.as_str().to_string())
            .set_tee_key(&identity.tee_key_pem)
            .build()
            .map_err(|_| FetchError::Trustee)?;
    Ok((client, status))
}
fn classify(status: &SignerStatus) -> FetchError {
    status.error().unwrap_or(FetchError::Trustee)
}
const TRUSTEE_OPERATION_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);
async fn call<T>(
    status: &SignerStatus,
    future: impl std::future::Future<Output = kbs_protocol::Result<T>>,
) -> Result<T, FetchError> {
    tokio::select! {
        biased;
        error=status.failed()=>Err(error),
        _=tokio::time::sleep(TRUSTEE_OPERATION_TIMEOUT)=>{ tracing::warn!("Trustee SDK call timed out"); Err(FetchError::Retry { retry_after: None }) },
        // Upstream retry diagnostics include response bodies. Only expose our typed classes.
        result=future.with_subscriber(tracing::subscriber::NoSubscriber::default())=>result.map_err(|_|classify(status)),
    }
}
pub async fn refresh(
    target: &ConnectTarget,
    api_key: &SecretString,
    identity: &TrusteeIdentity,
) -> Result<SecretString, FetchError> {
    let (mut client, status) = client(target, api_key, identity).await?;
    let (token, _) = call(&status, client.get_token()).await?;
    Ok(token.content.into())
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Resource {
    v: u8,
    account_id: String,
    keys: Vec<ResourceKey>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ResourceKey {
    kid: String,
    #[serde(rename = "status")]
    _status: KeyStatus,
    public_key: String,
    private_key: SecretString,
}
enum ResourceTag {
    Index,
    Slot(AccountKeySlot),
}
impl ResourceTag {
    fn tag(&self) -> &'static str {
        match self {
            Self::Index => "index",
            Self::Slot(slot) => slot.tag(),
        }
    }
}
trait ResourceReader {
    async fn read(&mut self, tag: ResourceTag) -> Result<zeroize::Zeroizing<Vec<u8>>, FetchError>;
}
struct TrusteeResources<'a> {
    account: &'a str,
    client: &'a mut kbs_protocol::client::KbsClient<
        Box<dyn kbs_protocol::evidence_provider::EvidenceProvider>,
    >,
    status: &'a SignerStatus,
}
impl ResourceReader for TrusteeResources<'_> {
    async fn read(&mut self, tag: ResourceTag) -> Result<zeroize::Zeroizing<Vec<u8>>, FetchError> {
        let mut uri = url::Url::parse("kbs:///").map_err(|_| FetchError::Fatal)?;
        uri.path_segments_mut()
            .map_err(|_| FetchError::Fatal)?
            .extend([self.account, "account-key", tag.tag()]);
        let uri =
            kbs_protocol::ResourceUri::try_from(uri.as_str()).map_err(|_| FetchError::Fatal)?;
        Ok(zeroize::Zeroizing::new(
            call(self.status, self.client.get_resource(uri)).await?,
        ))
    }
}
async fn indexed_keys(
    reader: &mut impl ResourceReader,
    account: &str,
) -> Result<AccountKeyStore, FetchError> {
    // Index and slot reads can straddle a publication or physical slot reuse.
    for _ in 0..3 {
        let bytes = reader.read(ResourceTag::Index).await?;
        let index = AccountKeyIndex::parse(&bytes, account).map_err(|_| FetchError::Fatal)?;
        let active_generation = index
            .generations
            .iter()
            .map(|e| e.generation)
            .max()
            .ok_or(FetchError::Fatal)?;
        let mut keys = AccountKeyStore::default();
        let mut changed = false;
        for entry in index.generations {
            let bytes = reader.read(ResourceTag::Slot(entry.slot)).await?;
            if bytes.len() > ACCOUNT_KEY_RESOURCE_LIMIT {
                return Err(FetchError::Fatal);
            }
            let resource: Resource =
                serde_json::from_slice(&bytes).map_err(|_| FetchError::Fatal)?;
            if resource.v != 1 || resource.account_id != account || resource.keys.len() > 1 {
                return Err(FetchError::Fatal);
            }
            let Some(key) = resource.keys.into_iter().next() else {
                changed = true;
                break;
            };
            if key.kid != entry.kid {
                changed = true;
                break;
            }
            let private = envelope::key_bytes(&key.private_key).map_err(|_| FetchError::Fatal)?;
            if envelope::public_key(&*private).map_err(|_| FetchError::Fatal)?
                != *envelope::key_bytes(&key.public_key).map_err(|_| FetchError::Fatal)?
            {
                return Err(FetchError::Fatal);
            }
            let status = if entry.generation == active_generation {
                KeyStatus::Active
            } else {
                KeyStatus::Retiring
            };
            keys.insert_released(account.into(), key.kid, status, private)
                .map_err(|_| FetchError::Fatal)?;
        }
        if !changed {
            keys.validate_admission(account)
                .map_err(|_| FetchError::Fatal)?;
            return Ok(keys);
        }
    }
    Err(FetchError::Trustee)
}
pub async fn fetch(
    target: &ConnectTarget,
    api_key: &SecretString,
    identity: &TrusteeIdentity,
) -> Result<Admission, FetchError> {
    let claims = init_claims(&identity.init_data)?;
    if claims["unc.runtime_id"] != target.runtime_id {
        return Err(FetchError::Fatal);
    }
    let account = &claims["unc.account"];
    let (mut client, status) = client(target, api_key, identity).await?;
    call(&status, client.get_token()).await?;
    let account_keys = indexed_keys(
        &mut TrusteeResources {
            account,
            client: &mut client,
            status: &status,
        },
        account,
    )
    .await?;
    let (token, key) = call(&status, client.get_token()).await?;
    let mut identity = identity.clone();
    identity.tee_key_pem = key.to_pem().map_err(|_| FetchError::Fatal)?.as_str().into();
    Ok(Admission {
        mode: AdmissionMode::Trustee(identity),
        token: token.content.into(),
        account_id: account.clone(),
        account_keys,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::VecDeque;
    use zeroize::Zeroizing;

    struct Resources(VecDeque<(&'static str, Vec<u8>)>, usize);
    impl ResourceReader for Resources {
        async fn read(&mut self, tag: ResourceTag) -> Result<Zeroizing<Vec<u8>>, FetchError> {
            self.1 += 1;
            let (expected, bytes) = self.0.pop_front().ok_or(FetchError::Fatal)?;
            assert_eq!(expected, tag.tag());
            Ok(Zeroizing::new(bytes))
        }
    }
    fn index() -> Value {
        json!({"v":1,"accountId":"account","revision":2,"generations":[
            {"slot":"current","kid":"old","generation":1},
            {"slot":"next","kid":"new","generation":2}
        ]})
    }
    fn slot(kid: &str, private: u8) -> Value {
        json!({"v":1,"accountId":"account","keys":[{"kid":kid,"status":"active","publicKey":envelope::encode(&envelope::public_key(&[private;32]).unwrap()),"privateKey":envelope::encode(&[private;32])}]})
    }
    fn resources(entries: Vec<(&'static str, Value)>) -> Resources {
        Resources(
            entries
                .into_iter()
                .map(|(tag, v)| (tag, serde_json::to_vec(&v).unwrap()))
                .collect(),
            0,
        )
    }
    #[tokio::test]
    async fn indexed_generations_select_active_and_preserve_retiring() {
        let mut reader = resources(vec![
            ("index", index()),
            ("current", slot("old", 1)),
            ("next", slot("new", 2)),
        ]);
        let keys = indexed_keys(&mut reader, "account").await.unwrap();
        assert_eq!(keys.iter().count(), 2);
        assert_eq!(keys.get("old").unwrap().status, KeyStatus::Retiring);
        assert_eq!(keys.get("new").unwrap().status, KeyStatus::Active);
        assert_eq!(keys.sealing_context("old").unwrap().active_kid, "new");
    }
    #[tokio::test]
    async fn index_bounds_and_metadata_fail_before_slot_fetch() {
        let base = index();
        let mut malformed = vec![Value::Null];
        for (path, value) in [
            ("/accountId", json!("foreign")),
            ("/v", json!(2)),
            ("/revision", json!(0)),
            ("/generations/0/slot", json!("../../private")),
            ("/generations/1/slot", json!("current")),
            ("/generations/1/kid", json!("old")),
            ("/generations/1/generation", json!(1)),
            ("/generations/0/generation", json!(0)),
            (
                "/generations/0/generation",
                json!(super::super::client::ACCOUNT_KEY_MAX_ORDINAL + 1),
            ),
            ("/generations", json!([])),
            ("/generations", json!([{}, {}, {}])),
        ] {
            let mut invalid = base.clone();
            *invalid.pointer_mut(path).unwrap() = value;
            malformed.push(invalid);
        }
        for invalid in malformed {
            let mut reader = resources(vec![("index", invalid)]);
            assert!(matches!(
                indexed_keys(&mut reader, "account").await,
                Err(FetchError::Fatal)
            ));
            assert_eq!(reader.1, 1);
        }
        let mut reader = Resources(
            VecDeque::from([("index", vec![b' '; ACCOUNT_KEY_RESOURCE_LIMIT + 1])]),
            0,
        );
        assert!(matches!(
            indexed_keys(&mut reader, "account").await,
            Err(FetchError::Fatal)
        ));
        let mut missing = resources(vec![]);
        assert!(indexed_keys(&mut missing, "account").await.is_err());
    }
    #[tokio::test]
    async fn slot_reuse_and_tombstones_reread_index_at_most_three_times() {
        let tombstone = json!({"v":1,"accountId":"account","keys":[]});
        for mismatch in [tombstone, slot("different", 3)] {
            let mut reader = resources(vec![
                ("index", index()),
                ("current", mismatch.clone()),
                ("index", index()),
                ("current", slot("old", 1)),
                ("next", slot("new", 2)),
            ]);
            assert_eq!(
                indexed_keys(&mut reader, "account")
                    .await
                    .unwrap()
                    .iter()
                    .count(),
                2
            );
            assert_eq!(reader.1, 5);
            let mut reader = resources(
                (0..3)
                    .flat_map(|_| vec![("index", index()), ("current", mismatch.clone())])
                    .collect(),
            );
            assert!(matches!(
                indexed_keys(&mut reader, "account").await,
                Err(FetchError::Trustee)
            ));
            assert_eq!(reader.1, 6);
        }
    }
    #[tokio::test]
    async fn slot_private_public_agreement_and_account_are_required() {
        for (path, value) in [
            ("/accountId", json!("foreign")),
            (
                "/keys/0/publicKey",
                slot("old", 9)["keys"][0]["publicKey"].clone(),
            ),
            ("/keys/0/privateKey", json!("bad")),
            ("/v", json!(2)),
        ] {
            let mut invalid = slot("old", 1);
            *invalid.pointer_mut(path).unwrap() = value;
            let mut reader = resources(vec![("index", index()), ("current", invalid)]);
            assert!(matches!(
                indexed_keys(&mut reader, "account").await,
                Err(FetchError::Fatal)
            ));
        }
    }
}
