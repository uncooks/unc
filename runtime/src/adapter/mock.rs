use std::path::Path;

use async_trait::async_trait;

use super::{Adapter, AdapterCapabilities, InterruptMethod, ScreenParser, StopMethod};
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

    fn format_input(&self, text: &str) -> String {
        format!("{text}\n")
    }

    fn interrupt_method(&self) -> InterruptMethod {
        InterruptMethod::PtyInterrupt
    }

    fn stop_method(&self) -> StopMethod {
        StopMethod::Signal(nix::sys::signal::Signal::SIGTERM)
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
}
