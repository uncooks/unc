//! CP launch signatures are requested without exposing the launch private key.
const LAUNCH_STATEMENT_HTTP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

use super::{
    bootstrap::{ConnectTarget, FetchError},
    SecretString,
};
use async_trait::async_trait;
use base64_022::{engine::general_purpose::STANDARD, Engine};
use kbs_protocol::evidence_provider::EvidenceProvider;
use serde_json::Value;
use std::sync::{
    atomic::{AtomicU8, Ordering},
    Arc,
};

#[derive(Clone, Default)]
pub struct SignerStatus(Arc<AtomicU8>, Arc<tokio::sync::Notify>);
impl SignerStatus {
    pub async fn failed(&self) -> FetchError {
        loop {
            let notified = self.1.notified();
            if let Some(error) = self.error() {
                return error;
            }
            notified.await;
        }
    }
    pub fn error(&self) -> Option<FetchError> {
        match self.0.load(Ordering::Acquire) {
            1 => Some(FetchError::Unauthorized),
            2 => Some(FetchError::Retry { retry_after: None }),
            3 => Some(FetchError::Fatal),
            _ => None,
        }
    }
}
pub struct LaunchStatementEvidence {
    http: reqwest::Client,
    endpoint: url::Url,
    runtime_id: String,
    api_key: SecretString,
    init_data: SecretString,
    public_key: Value,
    status: SignerStatus,
}
impl LaunchStatementEvidence {
    pub fn new(
        target: &ConnectTarget,
        api_key: SecretString,
        init_data: SecretString,
        public_key: Value,
        status: SignerStatus,
    ) -> Result<Self, FetchError> {
        // The signer always uses the CP origin, never the resource authority's origin.
        let mut cp = target.clone();
        cp.kbs_url = None;
        Ok(Self {
            http: reqwest::Client::builder()
                .connect_timeout(crate::http_timeouts::HTTP_CONNECT_TIMEOUT)
                .read_timeout(crate::http_timeouts::HTTP_READ_TIMEOUT)
                .timeout(LAUNCH_STATEMENT_HTTP_TIMEOUT)
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|_| FetchError::Fatal)?,
            endpoint: cp
                .endpoint()
                .map_err(|_| FetchError::Fatal)?
                .join("launch-statement")
                .map_err(|_| FetchError::Fatal)?,
            runtime_id: target.runtime_id.clone(),
            api_key,
            init_data,
            public_key,
            status,
        })
    }
    async fn evidence(&self, report_data: Vec<u8>) -> Result<Value, u8> {
        let body = zeroize::Zeroizing::new(serde_json::to_vec(&serde_json::json!({
            "runtimeId":self.runtime_id,"apiKey":self.api_key.as_str(),"initData":self.init_data.as_str(),"reportData":STANDARD.encode(report_data),"teePublicKey":self.public_key
        })).map_err(|_|3u8)?);
        struct Body(zeroize::Zeroizing<Vec<u8>>);
        impl AsRef<[u8]> for Body {
            fn as_ref(&self) -> &[u8] {
                &self.0
            }
        }
        let mut response = self
            .http
            .post(self.endpoint.clone())
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(bytes::Bytes::from_owner(Body(body)))
            .send()
            .await
            .map_err(|_| 2u8)?;
        match response.status().as_u16() {
            401 | 403 => return Err(1),
            429 | 500..=599 => return Err(2),
            200 => {}
            _ => return Err(3),
        }
        if response.content_length().is_some_and(|n| n > 64 * 1024) {
            return Err(3);
        }
        let mut bytes = zeroize::Zeroizing::new(Vec::new());
        while let Some(chunk) = response.chunk().await.map_err(|_| 2u8)? {
            if bytes.len() + chunk.len() > 64 * 1024 {
                return Err(3);
            }
            bytes.extend_from_slice(&chunk);
        }
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| 3u8)?;
        value
            .get("evidence")
            .filter(|v| v.is_object())
            .cloned()
            .ok_or(3)
    }
}
#[async_trait]
impl EvidenceProvider for LaunchStatementEvidence {
    async fn primary_evidence(&self, report_data: Vec<u8>) -> kbs_protocol::Result<Value> {
        match self.evidence(report_data).await {
            Ok(value) => {
                self.status.0.store(0, Ordering::Release);
                Ok(value)
            }
            Err(class) => {
                self.status.0.store(class, Ordering::Release);
                self.status.1.notify_waiters();
                // Never propagate HTTP bodies, tokens or credentials into upstream logs.
                Err(kbs_protocol::Error::GetEvidence(
                    "launch signer failed".into(),
                ))
            }
        }
    }
    async fn get_additional_evidence(&self, _: Vec<u8>) -> kbs_protocol::Result<String> {
        Ok(String::new())
    }
    async fn get_tee_type(&self) -> kbs_protocol::Result<kbs_types::Tee> {
        Ok(kbs_types::Tee::Tpm)
    }
}
