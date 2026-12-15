use unc_runtime::types::{GitProviderKind, VerifiedRepoOwner};

/// Owner for a local repository passed directly to the engine, never on the wire.
pub fn local() -> VerifiedRepoOwner {
    VerifiedRepoOwner {
        provider: GitProviderKind::Gitlab,
        forge_origin: "local".into(),
        repository_id: "1".into(),
    }
}
