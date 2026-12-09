use std::path::Path;

use async_trait::async_trait;

use super::{
    Adapter, AdapterCapabilities, InterruptMethod, PromptPattern, ScreenParser, SpawnMode,
    StopMethod,
};
use crate::types::{McpConfig, Result, SpawnConfig};

/// Bash-backed adapter for **local dev and automated tests** (via [`super::adapter_by_name`] with name `mock`).
/// **Not** a valid `adapter_type` on the WebSocket wire — use `claude`, `codex`, or `opencode` there only.
#[derive(Debug, Default, Clone)]
pub struct MockAdapter;

const MOCK_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
echo "mock starting"
printf 'ready> \n'
# EOF (a closed PTY or stdin) ends the loop; a final unterminated line still runs.
while IFS= read -r line || [[ -n "${line:-}" ]]; do
  [[ -z "${line:-}" ]] && continue
  echo "working: $line"
  sleep 0.05
  printf 'ready> \n'
done
"#;

#[async_trait]
impl Adapter for MockAdapter {
    fn name(&self) -> &str {
        "mock"
    }

    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities::default()
    }

    async fn configure_mcp(&self, _worktree: &Path, _config: &McpConfig) -> Result<()> {
        Ok(())
    }

    fn build_command(
        &self,
        _config: &SpawnConfig,
        _scratch_dir: &Path,
        _session_id: Option<&str>,
    ) -> (String, Vec<String>) {
        (
            "/bin/bash".to_string(),
            vec!["-c".to_string(), MOCK_SCRIPT.to_string()],
        )
    }

    fn prompt_patterns(&self) -> Vec<PromptPattern> {
        vec![PromptPattern {
            line_substring: "ready> ".to_string(),
        }]
    }

    fn format_input(&self, text: &str) -> String {
        format!("{text}\n")
    }

    fn interrupt_method(&self) -> InterruptMethod {
        InterruptMethod::PtyInterrupt
    }

    fn stop_method(&self) -> StopMethod {
        StopMethod::Signal(nix::sys::signal::Signal::SIGTERM)
    }

    fn response_marker(&self) -> Option<String> {
        Some("working: ".to_string())
    }

    fn screen_parser(&self) -> Box<dyn ScreenParser> {
        Box::new(SimpleScreenParser {
            prompt: "ready>".to_string(),
            response_marker: "working: ".to_string(),
        })
    }
}

/// Simple line-oriented parser for non-TUI CLIs (mock, and fallback for others).
pub struct SimpleScreenParser {
    pub prompt: String,
    pub response_marker: String,
}

impl ScreenParser for SimpleScreenParser {
    fn is_idle(&self, content: &str) -> bool {
        content.lines().any(|l| {
            let t = l.trim();
            t.strip_prefix(&self.prompt)
                .is_some_and(|rest| rest.trim().is_empty())
        })
    }

    fn classify_error(&self, _line: &str) -> Option<crate::types::AgentError> {
        None
    }

    fn extract_responses(&self, content: &str) -> Vec<String> {
        let mut blocks = Vec::new();
        for line in content.lines() {
            let t = line.trim();
            if let Some(rest) = t.strip_prefix(&self.response_marker) {
                let text = rest.trim();
                if !text.is_empty() {
                    blocks.push(text.to_string());
                }
            }
        }
        blocks
    }

    fn clean_content_lines(&self, content: &str) -> Vec<String> {
        content
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty())
            .collect()
    }
}

/// HTTP-mode stub adapter used by the http_supervisor integration tests.
/// Builds whichever command the test injects via `program` / `args` and
/// declares the listen-URL pattern + health path the supervisor will probe.
///
/// Not registered in `adapter_by_name` — test-only.
#[derive(Debug, Clone)]
pub struct HttpStubAdapter {
    pub program: String,
    pub args: Vec<String>,
}

#[async_trait]
impl Adapter for HttpStubAdapter {
    fn name(&self) -> &str {
        "http-stub"
    }

    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities::default()
    }

    fn spawn_mode(&self) -> SpawnMode {
        SpawnMode::Http {
            listen_url_pattern: r"test server listening on (http://[\d.]+:\d+)",
            health_path: "/health",
        }
    }

    async fn configure_mcp(&self, _scratch_dir: &Path, _config: &McpConfig) -> Result<()> {
        Ok(())
    }

    fn build_command(
        &self,
        _config: &SpawnConfig,
        _scratch_dir: &Path,
        _session_id: Option<&str>,
    ) -> (String, Vec<String>) {
        (self.program.clone(), self.args.clone())
    }

    // PTY-shaped stubs — unreachable in Http mode.
    fn prompt_patterns(&self) -> Vec<PromptPattern> {
        vec![]
    }
    fn format_input(&self, text: &str) -> String {
        text.to_string()
    }
    fn interrupt_method(&self) -> InterruptMethod {
        InterruptMethod::PtyInterrupt
    }
    fn stop_method(&self) -> StopMethod {
        StopMethod::Signal(nix::sys::signal::Signal::SIGTERM)
    }
    fn screen_parser(&self) -> Box<dyn ScreenParser> {
        Box::new(SimpleScreenParser {
            prompt: String::new(),
            response_marker: String::new(),
        })
    }
}
