//! Account-key release and in-memory secret custody.
pub mod attester;
pub mod client;
pub mod envelope;
pub mod key_store;
pub mod launch_statement;
pub mod trustee;

use serde::{Deserialize, Deserializer, Serializer};
use std::{collections::HashMap, ffi::OsStr, fmt, ops::Deref};
use zeroize::Zeroizing;

/// An opened credential. Copies erase their allocation when dropped.
///
/// Opened values require an explicit wire serializer:
/// ```compile_fail
/// #[derive(serde::Serialize)]
/// struct Snapshot {
///     secret: unc_runtime::kbs::SecretString,
/// }
/// ```
#[derive(Clone, Default, Eq, PartialEq)]
pub struct SecretString(Zeroizing<String>);
impl SecretString {
    pub fn new(value: String) -> Self {
        Self(Zeroizing::new(value))
    }
    pub fn as_str(&self) -> &str {
        self.0.as_str()
    }
}
impl Deref for SecretString {
    type Target = String;
    fn deref(&self) -> &String {
        &self.0
    }
}
impl From<String> for SecretString {
    fn from(v: String) -> Self {
        Self::new(v)
    }
}
impl From<&str> for SecretString {
    fn from(v: &str) -> Self {
        Self::new(v.into())
    }
}
impl AsRef<str> for SecretString {
    fn as_ref(&self) -> &str {
        self.as_str()
    }
}
impl AsRef<OsStr> for SecretString {
    fn as_ref(&self) -> &OsStr {
        OsStr::new(self.as_str())
    }
}
impl fmt::Debug for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("<redacted>")
    }
}
/// Serialize a credential at an explicitly selected protocol field.
pub(crate) fn serialize_wire_secret<S: Serializer>(
    value: &SecretString,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(value.as_str())
}
impl<'de> Deserialize<'de> for SecretString {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        String::deserialize(d).map(Self::new)
    }
}
pub type SecretMap = HashMap<String, SecretString>;

/// Wire decoding accepts ciphertext only. The opened state never deserializes.
#[derive(Debug, Clone)]
pub enum WireSecret {
    Sealed(envelope::SealedEnvelope),
    Opened(SecretString),
}
impl<'de> Deserialize<'de> for WireSecret {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        envelope::SealedEnvelope::deserialize(d).map(Self::Sealed)
    }
}
impl WireSecret {
    pub fn validate_binding(&self, expected: &envelope::SecretBinding) -> Result<(), String> {
        match self {
            Self::Sealed(value) => value.validate_binding(expected),
            Self::Opened(_) => Ok(()),
        }
    }
    pub fn kid(&self) -> Result<&str, String> {
        match self {
            Self::Sealed(value) => Ok(&value.kid),
            _ => Err("secret_unavailable".into()),
        }
    }
    pub fn open(&mut self, keys: &key_store::AccountKeyStore) -> Result<(), String> {
        if let Self::Sealed(envelope) = self {
            *self = Self::Opened(keys.open(envelope)?);
        }
        Ok(())
    }
    pub fn into_opened(self) -> Result<SecretString, String> {
        match self {
            Self::Opened(value) => Ok(value),
            Self::Sealed(_) => Err("secret_unavailable".into()),
        }
    }
}

impl PartialEq<str> for SecretString {
    fn eq(&self, v: &str) -> bool {
        self.as_str() == v
    }
}
impl PartialEq<&str> for SecretString {
    fn eq(&self, v: &&str) -> bool {
        self.as_str() == *v
    }
}

#[cfg(test)]
mod admission_tests;

pub mod bootstrap;
