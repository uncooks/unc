use super::SecretString;

/// Evidence creation is independent of the broker transport.
pub trait Attester: Send + Sync {
    fn attest(&self, runtime_public_key: &str, nonce: &[u8]) -> SoftwareAttestation;
}
pub struct SoftwareAttester {
    api_key: SecretString,
}
impl SoftwareAttester {
    pub fn new(api_key: SecretString) -> Self {
        Self { api_key }
    }
}
#[derive(Debug)]
pub struct SoftwareAttestation {
    pub api_key: SecretString,
}
impl Attester for SoftwareAttester {
    fn attest(&self, _runtime_public_key: &str, _nonce: &[u8]) -> SoftwareAttestation {
        SoftwareAttestation {
            api_key: self.api_key.clone(),
        }
    }
}

#[derive(Debug, Clone, Copy, Default, clap::ValueEnum)]
pub enum AttestationMode {
    #[default]
    Software,
}
