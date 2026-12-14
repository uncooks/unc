//! The runtime's per-adapter model catalog, shared and mutable.
//!
//! One `Arc<AdapterCatalog>` is built at boot and handed to both the
//! WebSocket client (which reads it for every `Handshake`) and the engine
//! (which reads a model's `context_length` at spawn). A credential change
//! re-discovers opencode's models and replaces that adapter's entry in
//! place, so the new provider's models reach the picker without restarting
//! the runtime, and a reconnect handshake reports the updated list rather
//! than the boot-time one.
//!
//! Locking is `std::sync::RwLock`: every accessor copies what it needs and
//! drops the guard before returning, so no guard is ever held across an
//! await.

use std::sync::RwLock;

use crate::types::ModelEntry;
use crate::wire::AdapterEntry;

/// Metadata for a single adapter this runtime supports.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AdapterInfo {
    pub id: String,
    pub name: String,
    pub models: Vec<ModelEntry>,
}

/// Per-adapter model cap. The control plane's `adapterEntrySchema` declares
/// `models: z.array(modelEntrySchema).max(1024)`, and a `Handshake` carrying
/// more fails that parse WHOLE — not just the offending adapter — so the
/// runtime enforces the same bound before anything reaches the wire.
pub const MAX_MODELS_PER_ADAPTER: usize = 1024;

/// What `replace_models` had to drop to stay inside [`MAX_MODELS_PER_ADAPTER`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Truncation {
    pub truncated: bool,
    pub dropped: usize,
}

/// The live adapter catalog.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct CatalogSnapshot {
    #[serde(skip)]
    pub generation: u64,
    pub adapters: Vec<AdapterInfo>,
}

#[derive(Debug)]
pub struct AdapterCatalog {
    inner: RwLock<CatalogSnapshot>,
    changed: tokio::sync::watch::Sender<u64>,
}

impl Default for AdapterCatalog {
    fn default() -> Self {
        Self::empty()
    }
}

impl AdapterCatalog {
    /// Every adapter's list is capped on the way in. The boot catalog reaches
    /// the wire through `entries()` without passing `replace_models`, so a
    /// probe that discovers more than [`MAX_MODELS_PER_ADAPTER`] models would
    /// otherwise produce a `Handshake` the control plane rejects whole, and
    /// the runtime would advertise nothing at all.
    pub fn new(adapters: Vec<AdapterInfo>) -> Self {
        let adapters = adapters
            .into_iter()
            .map(|mut adapter| {
                let (models, _) = cap_models(adapter.models, None);
                adapter.models = models;
                adapter
            })
            .collect();
        Self {
            inner: RwLock::new(CatalogSnapshot {
                generation: 0,
                adapters,
            }),
            changed: tokio::sync::watch::channel(0).0,
        }
    }

    /// An empty catalog. Tests and the local harness construct runtimes that
    /// advertise nothing.
    pub fn empty() -> Self {
        Self::new(Vec::new())
    }

    /// Snapshot in wire shape, for the handshake. Built under the guard and
    /// returned owned: the caller serializes it into a `WireSignal`, and
    /// holding the read lock across that would block a credential change for
    /// no reason.
    pub fn entries(&self) -> Vec<AdapterEntry> {
        self.read()
            .adapters
            .iter()
            .map(|a| AdapterEntry {
                id: a.id.clone(),
                name: a.name.clone(),
                models: a.models.clone(),
            })
            .collect()
    }

    /// `context_length` for one adapter's model, if the catalog knows it.
    /// Called once per spawn so the HTTP protocol can emit `ContextLength`
    /// without a per-agent `/provider` query.
    pub fn context_length(&self, adapter_id: &str, model_id: &str) -> Option<u32> {
        self.read()
            .adapters
            .iter()
            .find(|a| a.id == adapter_id)
            .and_then(|a| a.models.iter().find(|m| m.id == model_id))
            .and_then(|m| m.context_length)
    }

    /// Resolve a selected alias or exact id against one consistent snapshot.
    /// Empty catalogs accept adapter-defined ids for local and mock runtimes.
    pub fn resolve_model(&self, adapter_id: &str, id: &str) -> crate::types::Result<String> {
        let entries = self.read();
        let Some(adapter) = entries.adapters.iter().find(|a| a.id == adapter_id) else {
            return Ok(id.to_owned());
        };
        if adapter.models.is_empty() {
            return Ok(id.to_owned());
        }
        let model = adapter.models.iter().find(|m| m.id == id).ok_or_else(|| {
            crate::types::RuntimeError::Other(format!(
                "model {id:?} is unavailable for adapter {adapter_id}"
            ))
        })?;
        if let Some(target) = &model.resolves_to {
            if adapter
                .models
                .iter()
                .any(|m| &m.id == target && m.resolves_to.is_none())
            {
                return Ok(target.clone());
            }
            return Err(crate::types::RuntimeError::Other(format!(
                "model family {id:?} has no available concrete target"
            )));
        }
        Ok(model.id.clone())
    }

    /// Whether the catalog carries an entry for this adapter at all.
    pub fn has_adapter(&self, adapter_id: &str) -> bool {
        self.read().adapters.iter().any(|a| a.id == adapter_id)
    }

    /// Replace one adapter's model list.
    ///
    /// `changed_provider` names the provider whose credential just changed, if
    /// any, and it is ORDERING, not decoration. opencode returns providers in
    /// its own order, so a plain head-`MAX_MODELS_PER_ADAPTER` truncation would
    /// drop whichever providers happen to sort last — including, precisely
    /// when it matters, the one the user just authenticated. Putting its
    /// models first guarantees they survive.
    ///
    /// A logout passes `None`: that provider has left `connected` and
    /// contributes no models, so there is nothing to prioritize.
    ///
    /// An unknown `adapter_id` is a no-op — the catalog only ever holds the
    /// adapters `main.rs` built it with.
    /// Returns the list as STORED — capped and reordered. The caller answers
    /// the command with it, and answering with its own uncapped input would
    /// fail the control plane`s max-1024 result schema while the credential
    /// had already been written.
    pub fn replace_models(
        &self,
        adapter_id: &str,
        models: Vec<ModelEntry>,
        changed_provider: Option<&str>,
    ) -> (Vec<ModelEntry>, Truncation) {
        let (models, truncation) = cap_models(models, changed_provider);
        let mut snapshot = self.write();
        if let Some(adapter) = snapshot.adapters.iter_mut().find(|a| a.id == adapter_id) {
            if adapter.models != models {
                adapter.models = models.clone();
                snapshot.generation += 1;
                self.changed.send_replace(snapshot.generation);
            }
        }
        (models, truncation)
    }

    pub fn snapshot(&self) -> CatalogSnapshot {
        self.read().clone()
    }

    pub fn subscribe(&self) -> tokio::sync::watch::Receiver<u64> {
        self.changed.subscribe()
    }

    /// Reject discovery that started before a concurrent credential refresh.
    pub fn replace_snapshot(&self, generation: u64, adapters: Vec<AdapterInfo>) -> bool {
        let adapters = Self::new(adapters).snapshot().adapters;
        let mut snapshot = self.write();
        if snapshot.generation != generation || snapshot.adapters == adapters {
            return false;
        }
        snapshot.adapters = adapters;
        snapshot.generation += 1;
        self.changed.send_replace(snapshot.generation);
        true
    }

    pub(super) fn classify_claude_model(&self, model: &str) -> super::claude_models::ModelWindow {
        let snapshot = self.read();
        let models = snapshot
            .adapters
            .iter()
            .find(|a| a.id == "claude")
            .map(|a| a.models.as_slice())
            .unwrap_or(&[]);
        super::claude_models::classify_in(&[], models, model)
    }

    /// A poisoned catalog lock cannot corrupt anything: the guarded value is a
    /// plain `Vec` replaced wholesale, never left half-updated. Recovering the
    /// inner value keeps one panicking writer from taking the runtime's whole
    /// model catalog down with it.
    fn read(&self) -> std::sync::RwLockReadGuard<'_, CatalogSnapshot> {
        self.inner.read().unwrap_or_else(|e| e.into_inner())
    }

    fn write(&self) -> std::sync::RwLockWriteGuard<'_, CatalogSnapshot> {
        self.inner.write().unwrap_or_else(|e| e.into_inner())
    }
}

/// Order `changed_provider`'s models first, then cap. Split out so the policy
/// is testable without a catalog.
fn cap_models(
    mut models: Vec<ModelEntry>,
    changed_provider: Option<&str>,
) -> (Vec<ModelEntry>, Truncation) {
    if let Some(provider) = changed_provider {
        // Model ids are `<provider>/<model>`; match on the prefix so a
        // provider whose name is a prefix of another ("zai" vs
        // "zai-coding-plan") does not borrow its neighbour's models.
        let prefix = format!("{provider}/");
        // `sort_by_key` is stable, so everything keeps its relative
        // `/provider` order within each group.
        models.sort_by_key(|m| !m.id.starts_with(&prefix));
    }
    let original_len = models.len();
    let available: std::collections::HashSet<_> = models.iter().map(|m| m.id.clone()).collect();
    let mut retained = std::collections::HashSet::new();
    for model in &models {
        let mut required = vec![model.id.clone()];
        if let Some(target) = &model.resolves_to {
            if !available.contains(target) {
                continue;
            }
            required.push(target.clone());
        }
        let extra = required.iter().filter(|id| !retained.contains(*id)).count();
        if retained.len() + extra <= MAX_MODELS_PER_ADAPTER {
            retained.extend(required);
        }
    }
    let mut seen = std::collections::HashSet::new();
    models.retain(|m| retained.contains(&m.id) && seen.insert(m.id.clone()));
    let dropped = original_len - models.len();
    if dropped == 0 {
        return (models, Truncation::default());
    }
    tracing::warn!(
        dropped,
        cap = MAX_MODELS_PER_ADAPTER,
        changed_provider = ?changed_provider,
        "adapter catalog: model list exceeded the wire cap; dropped the overflow"
    );
    (
        models,
        Truncation {
            truncated: true,
            dropped,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model(id: &str, ctx: Option<u32>) -> ModelEntry {
        ModelEntry {
            tier: None,
            family: None,
            version: None,
            label: None,
            resolves_to: None,
            id: id.to_string(),
            context_length: ctx,
            output_limit: None,
            efforts: Vec::new(),
        }
    }

    fn catalog() -> AdapterCatalog {
        AdapterCatalog::new(vec![
            AdapterInfo {
                id: "claude".into(),
                name: "Claude".into(),
                models: vec![model("sonnet", Some(200_000))],
            },
            AdapterInfo {
                id: "opencode".into(),
                name: "OpenCode".into(),
                models: vec![],
            },
        ])
    }

    #[test]
    fn entries_carry_every_adapter_in_wire_shape() {
        let entries = catalog().entries();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].id, "claude");
        assert_eq!(entries[0].name, "Claude");
        assert_eq!(entries[0].models[0].id, "sonnet");
        assert_eq!(entries[1].id, "opencode");
    }

    #[test]
    fn context_length_resolves_per_adapter() {
        let c = catalog();
        assert_eq!(c.context_length("claude", "sonnet"), Some(200_000));
        assert_eq!(c.context_length("claude", "nope"), None);
        assert_eq!(c.context_length("nope", "sonnet"), None);
    }

    #[test]
    fn replace_models_swaps_one_adapter_and_leaves_siblings() {
        let c = catalog();
        let (stored, t) = c.replace_models(
            "opencode",
            vec![model("zai-coding-plan/glm-4.7", Some(204_800))],
            Some("zai-coding-plan"),
        );
        assert_eq!(t, Truncation::default());
        assert_eq!(stored.len(), 1, "the caller answers with the stored list");
        assert_eq!(
            c.context_length("opencode", "zai-coding-plan/glm-4.7"),
            Some(204_800)
        );
        // The sibling adapter is untouched.
        assert_eq!(c.context_length("claude", "sonnet"), Some(200_000));
    }

    #[test]
    fn replace_models_ignores_an_unknown_adapter() {
        let c = catalog();
        let (_stored, t) = c.replace_models("mystery", vec![model("a/b", None)], None);
        assert_eq!(t, Truncation::default());
        assert!(!c.has_adapter("mystery"));
    }

    #[test]
    fn truncation_keeps_every_model_of_the_provider_that_changed() {
        // 1024 models from an already-connected provider, then the 7 that
        // belong to the provider whose credential was just stored. A head
        // truncation would discard exactly those 7 and report success.
        let mut models: Vec<ModelEntry> = (0..MAX_MODELS_PER_ADAPTER)
            .map(|i| model(&format!("incumbent/m{i}"), Some(1000)))
            .collect();
        for i in 0..7 {
            models.push(model(&format!("zai-coding-plan/glm-{i}"), Some(204_800)));
        }

        let c = catalog();
        let (stored, t) = c.replace_models("opencode", models, Some("zai-coding-plan"));

        assert!(t.truncated);
        assert_eq!(t.dropped, 7);
        // What the caller sends back over the wire, where the control plane
        // rejects anything above the cap — schema-checked at both ends.
        assert_eq!(stored.len(), MAX_MODELS_PER_ADAPTER);
        for i in 0..7 {
            assert_eq!(
                c.context_length("opencode", &format!("zai-coding-plan/glm-{i}")),
                Some(204_800),
                "the provider that just connected must survive the cap"
            );
        }
    }

    #[test]
    fn the_boot_catalog_is_capped_before_it_can_reach_a_handshake() {
        // A probe that finds more models than the wire allows must not turn
        // into a `Handshake` the control plane rejects WHOLE — the runtime
        // would then advertise no adapters at all, not merely a short list.
        let models: Vec<ModelEntry> = (0..MAX_MODELS_PER_ADAPTER + 51)
            .map(|i| model(&format!("p/m{i}"), None))
            .collect();
        let c = AdapterCatalog::new(vec![AdapterInfo {
            id: "opencode".into(),
            name: "OpenCode".into(),
            models,
        }]);
        assert_eq!(c.entries()[0].models.len(), MAX_MODELS_PER_ADAPTER);
    }

    #[test]
    fn a_provider_name_that_prefixes_another_does_not_borrow_its_models() {
        let models = vec![
            model("zai-coding-plan/glm-4.7", Some(1)),
            model("zai/grok", Some(2)),
        ];
        let (capped, _) = cap_models(models, Some("zai"));
        assert_eq!(
            capped[0].id, "zai/grok",
            "only `zai/` belongs to provider `zai`"
        );
    }

    #[test]
    fn truncation_without_a_changed_provider_keeps_the_head() {
        let models: Vec<ModelEntry> = (0..MAX_MODELS_PER_ADAPTER + 5)
            .map(|i| model(&format!("p/m{i}"), None))
            .collect();
        let (capped, t) = cap_models(models, None);
        assert_eq!(capped.len(), MAX_MODELS_PER_ADAPTER);
        assert_eq!(t.dropped, 5);
        assert_eq!(capped[0].id, "p/m0");
    }

    #[test]
    fn empty_catalog_answers_nothing() {
        let c = AdapterCatalog::empty();
        assert!(c.entries().is_empty());
        assert_eq!(c.context_length("claude", "sonnet"), None);
        assert!(!c.has_adapter("claude"));
    }
    #[test]
    fn resolution_accepts_aliases_concrete_and_empty_catalogs() {
        let mut alias = model("sol", None);
        alias.family = Some("sol".into());
        alias.resolves_to = Some("gpt-6-sol".into());
        let c = AdapterCatalog::new(vec![AdapterInfo {
            id: "codex".into(),
            name: "Codex".into(),
            models: vec![alias, model("gpt-6-sol", None)],
        }]);
        assert_eq!(c.resolve_model("codex", "sol").unwrap(), "gpt-6-sol");
        assert_eq!(c.resolve_model("codex", "gpt-6-sol").unwrap(), "gpt-6-sol");
        assert_eq!(
            c.resolve_model("codex", "gpt-5.6-sol")
                .unwrap_err()
                .error_class(),
            crate::types::ErrorClass::Permanent
        );
        assert_eq!(
            catalog().resolve_model("claude", "sonnet").unwrap(),
            "sonnet"
        );
        assert_eq!(
            catalog().resolve_model("opencode", "arbitrary").unwrap(),
            "arbitrary"
        );
        assert_eq!(
            AdapterCatalog::empty()
                .resolve_model("mock", "anything")
                .unwrap(),
            "anything"
        );
    }

    #[test]
    fn cap_reserves_family_target_even_at_the_tail() {
        let mut models = vec![model("sol", None)];
        models[0].resolves_to = Some("gpt-6-sol".into());
        models.extend((0..MAX_MODELS_PER_ADAPTER).map(|i| model(&format!("m{i}"), None)));
        models.push(model("gpt-6-sol", None));
        let (capped, _) = cap_models(models, None);
        assert_eq!(capped.len(), MAX_MODELS_PER_ADAPTER);
        assert!(capped.iter().any(|m| m.id == "sol"));
        assert!(capped.iter().any(|m| m.id == "gpt-6-sol"));
    }
    #[test]
    fn older_discovery_cannot_overwrite_a_newer_credential_refresh() {
        let c = catalog();
        let original = c.snapshot();
        let mut changes = c.subscribe();
        c.replace_models("opencode", vec![model("new/provider", Some(1000))], None);
        assert!(changes.has_changed().unwrap());
        assert_eq!(*changes.borrow_and_update(), 1);
        assert!(!c.replace_snapshot(original.generation, original.adapters));
        assert_eq!(c.context_length("opencode", "new/provider"), Some(1000));
        let snapshot = c.snapshot();
        assert!(!c.replace_snapshot(snapshot.generation, snapshot.adapters.clone()));
        let mut next = snapshot.adapters;
        next[0].models = vec![model("opus", Some(2_000_000))];
        assert!(c.replace_snapshot(snapshot.generation, next));
        assert_eq!(c.snapshot().generation, 2);
        assert_eq!(
            c.classify_claude_model("opus"),
            super::super::claude_models::ModelWindow::Sized(2_000_000)
        );
    }
}
