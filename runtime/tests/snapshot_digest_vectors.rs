use std::path::PathBuf;

use serde::Deserialize;
use unc_runtime::wire::{active_agents_snapshot_digest, ActiveAgentSnapshot};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotDigestVector {
    name: String,
    agents: Vec<ActiveAgentSnapshot>,
    stream_epoch: uuid::Uuid,
    state_sequence_high_water: u64,
    digest: String,
}

fn vectors() -> Vec<SnapshotDigestVector> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/snapshot_digest_vectors.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

#[test]
fn rust_digest_matches_every_cross_language_vector() {
    for vector in vectors() {
        assert_eq!(
            serde_json::to_value(active_agents_snapshot_digest(
                &vector.agents,
                vector.stream_epoch,
                vector.state_sequence_high_water,
            ))
            .unwrap(),
            vector.digest,
            "snapshot digest drifted for vector {}",
            vector.name
        );
    }
}
