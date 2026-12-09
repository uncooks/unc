//! `cargo run --release --bin outbox_bench [signals] [retained] [candidates]`
//!
//! Times durable signal delivery with retained exited-agent records and Codex
//! candidates on disk. Fails when delivery takes 5 s or longer.

use std::time::Duration;

const LIMIT: Duration = Duration::from_secs(5);

fn arg(index: usize, default: usize) -> usize {
    std::env::args()
        .nth(index)
        .and_then(|value| value.parse().ok())
        .unwrap_or(default)
}

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let signals = arg(1, 500);
    let retained = arg(2, 1_000);
    let candidates = arg(3, 1_000);
    let workdir = tempfile::tempdir()?;
    let report =
        unc_runtime::ws_client::run_outbox_bench(workdir.path(), retained, candidates, signals)
            .await?;
    println!(
        "outbox_bench: {} signals delivered in {:.3}s with {} retained exits and {} codex candidates (setup {:.3}s, open {:.3}s)",
        report.signals,
        report.delivery.as_secs_f64(),
        report.retained_exits,
        report.codex_candidates,
        report.setup.as_secs_f64(),
        report.open.as_secs_f64(),
    );
    if report.delivery >= LIMIT {
        eprintln!("outbox_bench: delivery exceeded {}s", LIMIT.as_secs());
        std::process::exit(1);
    }
    Ok(())
}
