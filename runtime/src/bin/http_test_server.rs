//! Test helper binary used by `runtime/tests/http_supervisor.rs`.
//!
//! Binds an axum server on `127.0.0.1:0`, prints
//!   `test server listening on http://127.0.0.1:<port>`
//! to stdout (matching the `HttpStubAdapter` listen_url_pattern), then serves
//! `GET /health` → 200 OK forever.
//!
//! Flags:
//!   --no-url   Suppress the listen-URL print (used to exercise the
//!              "listen URL timeout" failure path in the supervisor).
//!   --no-health Bind a port and print the URL, but never accept HTTP
//!              connections — exercises the health-probe timeout path.
//!   --port=<n> Bind port `n` instead of an ephemeral one. Other arguments
//!              are ignored, so the binary can stand in for a CLI.

use std::net::SocketAddr;

use axum::{routing::get, Router};

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let mut suppress_url = false;
    let mut no_health = false;
    let mut port = 0u16;
    for arg in std::env::args().skip(1) {
        match arg.as_str() {
            "--no-url" => suppress_url = true,
            "--no-health" => no_health = true,
            other => {
                if let Some(value) = other.strip_prefix("--port=") {
                    port = value.parse().expect("--port takes a number");
                }
            }
        }
    }

    let listener = tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port)))
        .await
        .expect("bind 127.0.0.1:0");
    let addr = listener.local_addr().expect("listener addr");

    if !suppress_url {
        println!("test server listening on http://{}", addr);
    }
    // Flush so the parent's line reader sees it promptly.
    use std::io::Write;
    let _ = std::io::stdout().flush();

    if no_health {
        // Hold the binding but never accept; the supervisor's per-attempt
        // timeout (1s) will fire repeatedly until the 15s deadline.
        drop(listener);
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        }
    }

    let app = Router::new().route("/health", get(|| async { "ok" }));
    axum::serve(listener, app).await.expect("serve");
}
