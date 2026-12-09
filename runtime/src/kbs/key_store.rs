use super::{
    client::KeyStatus,
    envelope::{self, SealedEnvelope},
    SecretString,
};
use std::collections::HashMap;
use zeroize::Zeroizing;

#[derive(Clone)]
pub struct AccountKey {
    pub private: Zeroizing<[u8; 32]>,
    pub account_id: String,
    pub status: KeyStatus,
    pub public: [u8; 32],
}
/// An admitted operation can seal after its socket session ends.
#[derive(Debug, Clone)]
pub struct SealingContext {
    pub account_id: String,
    pub active_kid: String,
    pub public_key: [u8; 32],
    #[cfg(test)]
    pub(crate) redactor: Option<crate::redaction::Redactor>,
}
impl SealingContext {
    pub fn seal(
        &self,
        binding: envelope::SecretBinding,
        plaintext: &[u8],
    ) -> Result<SealedEnvelope, String> {
        #[cfg(test)]
        let registry = self
            .redactor
            .as_ref()
            .unwrap_or_else(|| crate::redaction::global());
        #[cfg(not(test))]
        let registry = crate::redaction::global();
        registry
            .register(plaintext)
            .map_err(|_| crate::redaction::CAPACITY_ERROR_CODE.to_string())?;
        SealedEnvelope::seal(&self.public_key, &self.active_kid, plaintext, binding)
    }
}
#[derive(Default, Clone)]
pub struct AccountKeyStore {
    keys: HashMap<String, AccountKey>,
    #[cfg(test)]
    pub(crate) redactor: Option<crate::redaction::Redactor>,
}
impl std::fmt::Debug for AccountKeyStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AccountKeyStore")
            .field("key_count", &self.keys.len())
            .finish()
    }
}
impl AccountKeyStore {
    /// Borrow admitted keys without creating non-zeroizing private-key copies.
    pub fn iter(&self) -> impl Iterator<Item = (&str, &AccountKey)> {
        self.keys.iter().map(|(kid, key)| (kid.as_str(), key))
    }
    pub fn get(&self, kid: &str) -> Option<&AccountKey> {
        self.keys.get(kid)
    }
    /// Synthetic key insertion for local fixtures and interoperability probes.
    pub fn insert(&mut self, kid: String, key: Zeroizing<[u8; 32]>) -> Result<(), String> {
        self.insert_released(kid.clone(), kid, KeyStatus::Active, key)
    }
    pub fn insert_released(
        &mut self,
        account_id: String,
        kid: String,
        status: KeyStatus,
        private: Zeroizing<[u8; 32]>,
    ) -> Result<(), String> {
        if account_id.is_empty() || kid.is_empty() || self.keys.contains_key(&kid) {
            return Err("duplicate or empty account key metadata".into());
        }
        let public = envelope::public_key(&*private)?;
        self.keys.insert(
            kid,
            AccountKey {
                private,
                account_id,
                status,
                public,
            },
        );
        Ok(())
    }
    pub(super) fn validate_admission(&self, account_id: &str) -> Result<(), String> {
        if account_id.is_empty() {
            return Err("empty admission account ID".into());
        }
        if self.keys.values().any(|key| key.account_id != account_id) {
            return Err("released key account mismatch".into());
        }
        if self
            .keys
            .values()
            .filter(|key| key.status == KeyStatus::Active)
            .count()
            != 1
        {
            return Err("admission requires exactly one active account key".into());
        }
        Ok(())
    }
    pub fn sealing_context(&self, source_kid: &str) -> Result<SealingContext, String> {
        let source = self.keys.get(source_kid).ok_or("secret_unavailable")?;
        let mut active = self.keys.iter().filter(|(_, key)| {
            key.account_id == source.account_id && key.status == KeyStatus::Active
        });
        let (kid, key) = active.next().ok_or("secret_unavailable")?;
        if active.next().is_some() {
            return Err("secret_unavailable".into());
        }
        Ok(SealingContext {
            account_id: key.account_id.clone(),
            active_kid: kid.clone(),
            public_key: key.public,
            #[cfg(test)]
            redactor: self.redactor.clone(),
        })
    }
    pub fn len(&self) -> usize {
        self.keys.len()
    }
    pub fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }
    pub fn clear(&mut self) {
        self.keys.clear();
    }
    pub fn open(&self, env: &SealedEnvelope) -> Result<SecretString, String> {
        if env.v != 2 {
            return Err("secret_binding_mismatch".into());
        }
        let bind = env.bind.as_ref().ok_or("secret_binding_mismatch")?;
        let key = self.keys.get(&env.kid).ok_or("secret_unavailable")?;
        let plaintext = envelope::open(
            &*key.private,
            &env.enc,
            &env.ct,
            envelope::SECRET_INFO,
            &bind.aad(&env.kid)?,
        )
        .map_err(|_| "secret_unavailable".to_string())?;
        let value =
            std::str::from_utf8(&plaintext).map_err(|_| "secret_unavailable".to_string())?;
        #[cfg(test)]
        let registry = self
            .redactor
            .as_ref()
            .unwrap_or_else(|| crate::redaction::global());
        #[cfg(not(test))]
        let registry = crate::redaction::global();
        registry
            .register(value.as_bytes())
            .map_err(|_| crate::redaction::CAPACITY_ERROR_CODE.to_string())?;
        Ok(SecretString::new(value.to_owned()))
    }
}
impl Drop for AccountKeyStore {
    fn drop(&mut self) {
        self.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use envelope::{SealedEnvelope, SecretBinding};

    #[test]
    fn seal_and_open_fail_closed_at_redaction_capacity() {
        let r = crate::redaction::Redactor::with_capacity(1, 64);
        let mut keys = AccountKeyStore::default();
        keys.redactor = Some(r.clone());
        keys.insert("key".into(), Zeroizing::new([13; 32])).unwrap();
        let context = keys.sealing_context("key").unwrap();
        let binding = SecretBinding::new("runtime-env", "", "API_KEY");
        let env = context.seal(binding.clone(), b"registered").unwrap();
        assert_eq!(keys.open(&env).unwrap().as_str(), "registered");
        assert_eq!(
            context.seal(binding.clone(), b"overflow").unwrap_err(),
            crate::redaction::CAPACITY_ERROR_CODE
        );
        let unregistered =
            SealedEnvelope::seal(&context.public_key, "key", b"overflow", binding).unwrap();
        assert_eq!(
            keys.open(&unregistered).unwrap_err(),
            crate::redaction::CAPACITY_ERROR_CODE
        );
        assert_eq!(r.redact_bytes(b"registered"), crate::redaction::REDACTED);
        assert_eq!(keys.open(&env).unwrap().as_str(), "registered");
    }

    #[test]
    fn sealing_context_is_account_scoped_and_outlives_session_keys() {
        let mut keys = AccountKeyStore::default();
        keys.insert_released(
            "a".into(),
            "old-a".into(),
            KeyStatus::Retiring,
            Zeroizing::new([1; 32]),
        )
        .unwrap();
        keys.insert_released(
            "a".into(),
            "active-a".into(),
            KeyStatus::Active,
            Zeroizing::new([2; 32]),
        )
        .unwrap();
        keys.insert_released(
            "b".into(),
            "active-b".into(),
            KeyStatus::Active,
            Zeroizing::new([3; 32]),
        )
        .unwrap();
        let context = keys.sealing_context("old-a").unwrap();
        assert_eq!(context.account_id, "a");
        assert_eq!(context.active_kid, "active-a");
        drop(keys);
        let bind = SecretBinding::new("mcp-oauth-access", "https://mcp.example/api", "");
        let env = context.seal(bind.clone(), b"new-access-token").unwrap();
        let raw = envelope::open(
            &[2; 32],
            &env.enc,
            &env.ct,
            envelope::SECRET_INFO,
            &bind.aad(&env.kid).unwrap(),
        )
        .unwrap();
        assert_eq!(&**raw, b"new-access-token");
    }

    #[test]
    fn sealing_requires_one_active_key_for_the_source_account() {
        let mut keys = AccountKeyStore::default();
        keys.insert_released(
            "a".into(),
            "old".into(),
            KeyStatus::Retiring,
            Zeroizing::new([1; 32]),
        )
        .unwrap();
        assert!(keys.sealing_context("old").is_err());
        keys.insert_released(
            "a".into(),
            "one".into(),
            KeyStatus::Active,
            Zeroizing::new([2; 32]),
        )
        .unwrap();
        keys.insert_released(
            "a".into(),
            "two".into(),
            KeyStatus::Active,
            Zeroizing::new([3; 32]),
        )
        .unwrap();
        assert!(keys.sealing_context("old").is_err());
        assert!(keys.sealing_context("absent").is_err());
    }

    #[test]
    fn open_registers_v2_values_and_rejects_unbound_envelopes() {
        let private = Zeroizing::new([13; 32]);
        let public = envelope::public_key(&*private).unwrap();
        let mut env = SealedEnvelope::seal(
            &public,
            "key",
            b"opened-value-sentinel",
            SecretBinding::new("runtime-env", "", "API_KEY"),
        )
        .unwrap();
        let mut keys = AccountKeyStore::default();
        keys.insert("key".into(), private).unwrap();
        assert_eq!(keys.open(&env).unwrap().as_str(), "opened-value-sentinel");
        assert_eq!(
            crate::redaction::redact_bytes(b"opened-value-sentinel"),
            b"[redacted]"
        );
        env.bind = None;
        env.v = 1;
        assert_eq!(keys.open(&env).unwrap_err(), "secret_binding_mismatch");
    }
}
