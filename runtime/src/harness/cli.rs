use std::io::{BufRead, Write};

use crate::engine::RuntimeEngine;
use crate::types::{AgentId, Command, McpConfig, SpawnConfig};

pub async fn run_cli() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let engine = RuntimeEngine::new();
    let mut sig_rx = engine.subscribe_signals();

    let eng = std::sync::Arc::new(engine);
    let eng_signal = std::sync::Arc::clone(&eng);

    tokio::spawn(async move {
        while let Ok(sig) = sig_rx.recv().await {
            crate::telemetry::stderr(format_args!("[signal] {sig:?}\n"));
        }
    });

    crate::telemetry::stdout(format_args!("unc harness. Commands:\n"));
    crate::telemetry::stdout(format_args!(
        "  spawn <id> [--adapter claude|codex|opencode] [--prompt \"...\"] [--dir <path>]\n"
    ));
    crate::telemetry::stdout(format_args!("  input <id> <text...>\n"));
    crate::telemetry::stdout(format_args!("  interrupt <id>\n"));
    crate::telemetry::stdout(format_args!("  status <id>\n"));
    crate::telemetry::stdout(format_args!("  stop <id>\n"));
    crate::telemetry::stdout(format_args!("  quit\n"));

    let stdin = std::io::stdin();
    let mut reader = stdin.lock();
    let mut line = String::new();

    loop {
        crate::telemetry::stdout(format_args!("> "));
        std::io::stdout().flush()?;
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            break;
        }
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.is_empty() {
            continue;
        }
        match parts[0] {
            "quit" | "exit" => break,
            "spawn" => {
                if parts.len() < 2 {
                    crate::telemetry::stderr(format_args!("usage: spawn <id> [--adapter claude|codex|opencode] [--prompt \"...\"] [--dir <path>] [--worktree <branch>]\n"));
                    continue;
                }
                let id = AgentId::new(parts[1].to_string());
                let mut adapter = "claude".to_string();
                let mut prompt: Option<String> = None;
                let mut dir: Option<std::path::PathBuf> = None;
                let mut i = 2;
                while i < parts.len() {
                    match parts[i] {
                        "--adapter" if i + 1 < parts.len() => {
                            adapter = parts[i + 1].to_string();
                            i += 2;
                        }
                        "--prompt" if i + 1 < parts.len() => {
                            prompt = Some(parts[i + 1].to_string());
                            i += 2;
                        }
                        "--dir" if i + 1 < parts.len() => {
                            dir = Some(parts[i + 1].into());
                            i += 2;
                        }
                        _ => {
                            crate::telemetry::stderr(format_args!("unknown arg: {}\n", parts[i]));
                            i += 1;
                        }
                    }
                }
                let cwd = dir.unwrap_or_else(|| std::env::current_dir().unwrap_or_default());
                let spawn = SpawnConfig {
                    working_dir: cwd,
                    inactivity_idle_secs: 3600,
                    ..Default::default()
                };
                let cmd = Command::SpawnAgent {
                    agent_id: id,
                    task_id: "harness".to_string(),
                    adapter,
                    spawn: Box::new(spawn),
                    mcp: McpConfig::default(),
                    git: None,
                    linked_repos: vec![],
                    initial_prompt: prompt,
                    session_id: None,
                    session_resume_policy: crate::types::SessionResumePolicy::Required,
                    fork_from: None,
                    project_slug: "harness".to_string(),
                    files: Vec::new(),
                };
                if let Err(e) = eng_signal.handle_command(cmd).await {
                    crate::telemetry::stderr(format_args!("spawn failed: {e}\n"));
                }
            }
            "input" => {
                if parts.len() < 3 {
                    crate::telemetry::stderr(format_args!("usage: input <id> <text...>\n"));
                    continue;
                }
                let id = AgentId::new(parts[1].to_string());
                let text = parts[2..].join(" ");
                let cmd = Command::SendInput {
                    agent_id: id,
                    text,
                    triggering_event_id: None,
                    delivery_attempt_id: None,
                    expected_execution_generation: 0,
                    expected_spawn_incarnation_id: uuid::Uuid::nil(),
                    review_head_sha: None,
                };
                if let Err(e) = eng_signal.handle_command(cmd).await {
                    crate::telemetry::stderr(format_args!("input failed: {e}\n"));
                }
            }
            "interrupt" => {
                if parts.len() < 2 {
                    crate::telemetry::stderr(format_args!("usage: interrupt <id>\n"));
                    continue;
                }
                let id = AgentId::new(parts[1].to_string());
                let cmd = Command::InterruptAgent {
                    agent_id: id,
                    expected_execution_generation: None,
                    expected_spawn_incarnation_id: None,
                    expected_turn_epoch: None,
                };
                if let Err(e) = eng_signal.handle_command(cmd).await {
                    crate::telemetry::stderr(format_args!("interrupt failed: {e}\n"));
                }
            }
            "status" => {
                if parts.len() < 2 {
                    crate::telemetry::stderr(format_args!("usage: status <id>\n"));
                    continue;
                }
                let id = AgentId::new(parts[1].to_string());
                match eng_signal.status_note(&id).await {
                    Some(rec) => {
                        crate::telemetry::stderr(format_args!(
                            "[status] agent={} adapter={} state={:?} pid={:?} worktree={:?}\n",
                            rec.id, rec.adapter, rec.state, rec.pid, rec.worktree_name
                        ));
                    }
                    None => crate::telemetry::stderr(format_args!("no such agent: {id}\n")),
                }
            }
            "stop" => {
                if parts.len() < 2 {
                    crate::telemetry::stderr(format_args!("usage: stop <id>\n"));
                    continue;
                }
                let id = AgentId::new(parts[1].to_string());
                let cmd = Command::RemoveAgent { agent_id: id };
                match eng_signal.handle_command(cmd).await {
                    Ok(Some(answer)) if answer["done"] == true => {}
                    Ok(answer) => {
                        crate::telemetry::stderr(format_args!("stop did not finish: {answer:?}\n"))
                    }
                    Err(error) => crate::telemetry::stderr(format_args!("stop failed: {error}\n")),
                }
            }
            other => crate::telemetry::stderr(format_args!("unknown command: {other}\n")),
        }
    }

    Ok(())
}
