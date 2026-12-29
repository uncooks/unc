//! PTY-based runtime for spawning and observing agent CLIs (`claude`, `codex`, `opencode`; `mock` is test-only).

pub mod adapter;
pub mod agent_env;
pub mod agent_files;
pub mod agent_paths;
pub mod blocking;
pub mod detector;
pub mod dev_server;
pub mod docker;
pub mod document_client;
pub mod document_mutation;
pub mod engine;
pub mod git_transport;
pub mod materialization;
pub mod mise_gc;

pub mod harness;
pub mod http_timeouts;
pub mod kbs;
pub mod linked_repos;
pub mod mcp_cli;
pub mod mcp_oauth;
pub mod mcp_proxy;
pub mod playwright;
pub mod pre_push_hook;
pub mod preview_tunnel;
pub mod priority;
mod proc_stat;
pub mod process_hardening;
pub mod provider;
pub mod pty;
pub mod redaction;
pub mod redaction_policy;
pub mod repo;
pub mod safe_remove;
pub mod sandbox;
pub mod telemetry;
#[cfg(test)]
mod test_clock;
#[cfg(test)]
mod test_exec;
#[cfg(test)]
mod test_logs;
pub mod timing;
pub mod toolchain;
pub mod types;
pub mod wire;
pub mod worktree;
pub mod ws_client;
pub mod ws_timeouts;

pub use engine::RuntimeEngine;
pub use types::*;

#[cfg(test)]
extern crate self as unc_runtime;

pub mod snapshot;

pub mod connect_args;
#[cfg(target_os = "linux")]
pub mod init;
pub mod release_authority;
