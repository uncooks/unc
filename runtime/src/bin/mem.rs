use std::collections::HashMap;
use std::io::{self, IsTerminal, Read};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use unc_runtime::agent_files::valid_memory_version_token;

const PROTOCOL_VERSION: &str = "2024-11-05";

#[derive(Debug, thiserror::Error)]
enum MemError {
    #[error("{0}")]
    Usage(String),
    #[error("MCP proxy URL not configured; set UNC_MCP_PROXY_URL or pass --url <url>")]
    MissingUrl,
    #[error("HTTP error: {0}")]
    Http(#[from] reqwest::Error),
    #[error("MCP request failed with status {status}: {message}")]
    Status {
        status: reqwest::StatusCode,
        message: String,
    },
    #[error("MCP error: {0}")]
    Mcp(String),
    #[error("invalid MCP response: {0}")]
    InvalidResponse(String),
    #[error("stdin read failed: {0}")]
    Stdin(#[from] io::Error),
}

#[derive(Debug)]
struct Config {
    url: String,
    project: Option<String>,
    command: Command,
}

#[derive(Debug, PartialEq, Eq)]
struct MemoryRef {
    project: Option<String>,
    id: u64,
}

#[derive(Debug)]
enum Command {
    Search {
        query: Option<String>,
        kind: Option<String>,
        limit: Option<u64>,
        skip: u64,
    },
    Get {
        refs: Vec<MemoryRef>,
        overwrite: bool,
    },
    Kinds,
    Projects,
    Save {
        kind: String,
        description: String,
        content: String,
        content_source: ContentSource,
    },
    Update {
        id: u64,
        description: Option<String>,
        content: Option<String>,
        content_source: Option<ContentSource>,
        /// True when the body came from this agent's own scratch file for this
        /// id, which is the only case where the sidecar version describes the
        /// bytes being sent.
        from_scratch_file: bool,
        rationale: String,
    },
    Patch {
        id: u64,
        old_string: String,
        new_string: String,
        new_source: ContentSource,
        rationale: String,
    },
    Rm {
        id: u64,
    },
    Help,
}

#[tokio::main]
async fn main() {
    if let Err(e) = run().await {
        eprintln!("mem: {e}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), MemError> {
    let config = parse_args(std::env::args().skip(1).collect())?;
    run_config(config).await
}

async fn run_config(config: Config) -> Result<(), MemError> {
    match config.command {
        Command::Help => {
            print_help();
            Ok(())
        }
        Command::Search {
            query,
            kind,
            limit,
            skip,
        } => {
            let mut args = serde_json::Map::new();
            if let Some(project) = &config.project {
                args.insert("project".to_string(), Value::String(project.clone()));
            }
            if let Some(q) = query {
                if !q.is_empty() {
                    args.insert("query".to_string(), Value::String(q));
                }
            }
            if let Some(k) = kind {
                args.insert("kind".to_string(), Value::String(k));
            }
            if let Some(limit) = limit {
                args.insert("limit".to_string(), Value::Number(limit.into()));
            }
            args.insert("skip".to_string(), Value::Number(skip.into()));
            let data = call_tool(&config.url, "memory_search", Value::Object(args)).await?;
            render_search(&data.data)
        }
        Command::Get { refs, overwrite } => {
            let agent_dir = agent_dir();
            for (idx, memory_ref) in refs.iter().enumerate() {
                let project = memory_ref.project.as_ref().or(config.project.as_ref());
                let mut args = serde_json::Map::new();
                args.insert("id".to_string(), Value::Number(memory_ref.id.into()));
                if let Some(project) = project {
                    args.insert("project".to_string(), Value::String(project.clone()));
                }
                let text = call_tool_text(&config.url, "get_memory", Value::Object(args)).await?;
                if idx > 0 {
                    println!();
                }
                let (header, body) = split_memory_header(&text);
                // The `version:` line is plumbing between `mem` and the server:
                // consumed here, never printed, whether or not a file is written.
                let (header, version) = take_version_line(header);
                let file_line = agent_dir.as_ref().and_then(|dir| {
                    let project = memory_ref
                        .project
                        .clone()
                        .or_else(|| {
                            header
                                .lines()
                                .find_map(|line| line.strip_prefix("project: ").map(str::to_owned))
                        })
                        .or_else(|| config.project.clone())
                        .or_else(|| std::env::var("UNC_PROJECT_SLUG").ok());
                    let project = project.filter(|p| valid_project_slug(p))?;
                    let dir = dir.join(project).join("mem");
                    let name = body_file_name(memory_ref.project.as_deref(), memory_ref.id);
                    match sync_body_file(&dir, &name, body, version.as_deref(), overwrite) {
                        Ok(outcome) => Some(file_header_line(outcome, &dir.join(&name))),
                        Err(e) => {
                            // A read must still succeed when the disk does not.
                            eprintln!("mem: could not write {}: {e}", dir.join(&name).display());
                            None
                        }
                    }
                });
                let out = match file_line {
                    Some(line) => format!("{header}\n{line}\n\n{body}"),
                    None => format!("{header}\n\n{body}"),
                };
                print!("{out}");
                if !out.ends_with('\n') {
                    println!();
                }
            }
            Ok(())
        }
        Command::Kinds => {
            let data = call_tool(
                &config.url,
                "list_memory_kinds",
                match &config.project {
                    Some(project) => json!({ "project": project }),
                    None => json!({}),
                },
            )
            .await?;
            render_kinds(&data.data)
        }
        Command::Projects => {
            let data = call_tool(&config.url, "list_memory_projects", json!({})).await?;
            render_projects(&data.data)
        }
        Command::Save {
            kind,
            description,
            content,
            content_source,
        } => {
            reject_conflict_markers(&content)?;
            warn_escaped_newlines(content_source, &content);
            let data = call_tool(
                &config.url,
                "save_memory",
                json!({
                    "kind": kind,
                    "description": description,
                    "content": content,
                }),
            )
            .await?;
            render_write_result("saved", None, &data.data)
        }
        Command::Update {
            id,
            description,
            content,
            content_source,
            from_scratch_file,
            rationale,
        } => {
            if let Some(body) = content.as_ref() {
                reject_conflict_markers(body)?;
            }
            if let (Some(src), Some(c)) = (content_source, content.as_ref()) {
                warn_escaped_newlines(src, c);
            }
            let mut args = serde_json::Map::new();
            args.insert("id".to_string(), Value::Number(id.into()));
            if let Some(v) = scratch_version_for(id, from_scratch_file) {
                args.insert("version".to_string(), Value::String(v));
            }
            if let Some(d) = description {
                args.insert("description".to_string(), Value::String(d));
            }
            if let Some(c) = content {
                args.insert("content".to_string(), Value::String(c));
            }
            args.insert("rationale".to_string(), Value::String(rationale));
            let data = call_tool(&config.url, "update_memory", Value::Object(args)).await?;
            reconcile_scratch_after_write(id, from_scratch_file, data.version.as_deref());
            render_write_result("updated", Some(id), &data.data)
        }
        Command::Patch {
            id,
            old_string,
            new_string,
            new_source,
            rationale,
        } => {
            warn_escaped_newlines(ContentSource::Inline, &old_string);
            warn_escaped_newlines(new_source, &new_string);
            let mut args = serde_json::Map::new();
            args.insert("id".to_string(), Value::Number(id.into()));
            args.insert("old_string".to_string(), Value::String(old_string));
            args.insert("new_string".to_string(), Value::String(new_string));
            args.insert("rationale".to_string(), Value::String(rationale));
            // `patch` already requires a prior `get`, so the sidecar describes
            // the text `old_string` was copied from.
            if let Some(v) = scratch_version_for(id, true) {
                args.insert("version".to_string(), Value::String(v));
            }
            let data = call_tool(&config.url, "patch_memory", Value::Object(args)).await?;
            // A patch edits the stored text without going through the file.
            reconcile_scratch_after_write(id, false, None);
            render_write_result("patched", Some(id), &data.data)
        }
        Command::Rm { id } => {
            let dir = agent_mem_dir(None);
            let data = remove_memory(&config.url, id, dir.as_deref()).await?;
            render_write_result("deleted", Some(id), &data.data)
        }
    }
}

/* ————————————————————————————————————————————————————————————————————————— */
/*  Body files                                                              */
/*                                                                          */
/*  Every `mem get` drops the memory's raw body in the agent's scratch dir   */
/*  so an edit is a file edit, not a shell-quoting exercise. Mined sessions  */
/*  show agents hand-rolling this with heredocs, `$(cat …)` and `python3 -`  */
/*  wrappers, and 202 writes that silently stored a literal `\n` because a   */
/*  multi-paragraph body went through single quotes.                        */
/* ————————————————————————————————————————————————————————————————————————— */

/// Where a memory body was printed from, so the escaped-newline warning fires
/// only for text that actually went through the shell.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ContentSource {
    Inline,
    File,
    Stdin,
}

/// What `sync_body_file` did, so the caller can say so in the header line.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SyncOutcome {
    /// Written fresh (or forced by `--overwrite`).
    Wrote,
    /// Already byte-identical to the fetched body.
    Unchanged,
    /// The working file was edited and nothing moved server-side — kept.
    KeptLocalEdits,
    /// The working file was edited AND the memory moved on. Kept, but a write
    /// from it will be refused: the version it was composed against is stale.
    KeptLocalEditsVersionMoved,
}

/// The agent's own tmp dir, exported by the runtime at spawn. Outside a
/// spawned agent (e.g. local debugging), `mem get` prints without writing a file.
fn agent_dir() -> Option<PathBuf> {
    std::env::var("UNC_AGENT_DIR")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
}

fn agent_mem_dir(project: Option<&str>) -> Option<PathBuf> {
    let project = project
        .map(str::to_owned)
        .or_else(|| std::env::var("UNC_PROJECT_SLUG").ok())?;
    if !valid_project_slug(&project) {
        return None;
    }
    Some(agent_dir()?.join(project).join("mem"))
}

fn valid_project_slug(project: &str) -> bool {
    unc_runtime::agent_paths::validate_project_slug(project).is_ok()
}

fn body_file_name(_project: Option<&str>, id: u64) -> String {
    format!("{id}.md")
}

/// Sidecar holding the version the body file was fetched at. Dot-prefixed so a
/// `ls` of the scratch dir reads as just the memories.
fn version_sidecar_name(body_name: &str) -> String {
    format!(".{body_name}.version")
}

fn read_version_sidecar(dir: &Path, body_name: &str) -> Option<String> {
    std::fs::read_to_string(dir.join(version_sidecar_name(body_name)))
        .ok()
        .and_then(|v| parse_version_token(v.trim()))
}

#[cfg(unix)]
fn write_private(path: &Path, contents: &str) -> io::Result<()> {
    use std::io::Write as _;
    use std::os::unix::fs::OpenOptionsExt as _;
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?;
    f.write_all(contents.as_bytes())
}

#[cfg(not(unix))]
fn write_private(path: &Path, contents: &str) -> io::Result<()> {
    std::fs::write(path, contents)
}

/// Reconcile the on-disk body file with what the server just returned.
///
/// The working file is never silently replaced once the agent has touched it.
/// `version` separates "I edited this" from "someone else moved it": equal
/// versions mean any difference is the agent's own edit, a moved version means
/// the memory changed underneath and a write from this file will be refused
/// server-side. Either way the edited bytes survive — losing them costs a
/// re-read, and the actual write race is settled by the CAS, not here.
fn sync_body_file(
    dir: &Path,
    body_name: &str,
    server_body: &str,
    server_version: Option<&str>,
    overwrite: bool,
) -> io::Result<SyncOutcome> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join(body_name);
    let existing = std::fs::read_to_string(&path).ok();
    let record_version = || -> io::Result<()> {
        match server_version {
            Some(v) => write_private(&dir.join(version_sidecar_name(body_name)), v),
            None => match std::fs::remove_file(dir.join(version_sidecar_name(body_name))) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(e),
            },
        }
    };

    match existing {
        Some(ref cur) if cur == server_body => {
            record_version()?;
            Ok(SyncOutcome::Unchanged)
        }
        Some(_) if !overwrite => {
            let moved = match (read_version_sidecar(dir, body_name), server_version) {
                (Some(held), Some(now)) => held != now,
                // No sidecar (or no version rendered) is not evidence of a move.
                _ => false,
            };
            // Deliberately do NOT advance the sidecar here: the file still holds
            // an edit composed against the older version, and that is exactly
            // what the write must be rejected for.
            if moved {
                Ok(SyncOutcome::KeptLocalEditsVersionMoved)
            } else {
                Ok(SyncOutcome::KeptLocalEdits)
            }
        }
        _ => {
            write_private(&path, server_body)?;
            record_version()?;
            Ok(SyncOutcome::Wrote)
        }
    }
}

fn read_body_file(path: &Path) -> Result<String, MemError> {
    std::fs::read_to_string(path)
        .map_err(|e| MemError::Usage(format!("cannot read {}: {e}", path.display())))
}

/// Split a `get_memory` payload into its `key: value` header and the body.
///
/// The header is variable-length upstream (`project:`/`ref:`
/// and the archived-rule lines are all conditional), so the blank line is the
/// only stable boundary. The body half comes back byte-identical.
fn split_memory_header(text: &str) -> (&str, &str) {
    match text.find("\n\n") {
        Some(i) => (&text[..i], &text[i + 2..]),
        None => (text, ""),
    }
}

/// Pull the `version:` line out of the header. It is rendered for the `mem`
/// client alone and consumed here — no agent ever sees a version number.
fn take_version_line(header: &str) -> (String, Option<String>) {
    let mut version = None;
    let kept: Vec<&str> = header
        .lines()
        .filter(|l| match l.strip_prefix("version: ") {
            Some(v) => {
                version = parse_version_token(v.trim());
                false
            }
            None => true,
        })
        .collect();
    (kept.join("\n"), version)
}

/// The `file:` header line with the absolute agent-directory path.
fn file_header_line(outcome: SyncOutcome, path: &Path) -> String {
    let note = match outcome {
        SyncOutcome::Wrote | SyncOutcome::Unchanged => "",
        SyncOutcome::KeptLocalEdits => " (kept your edits; pass --overwrite to discard them)",
        SyncOutcome::KeptLocalEditsVersionMoved => {
            " (kept your edits, but the memory changed since you read it — a write from this file will be refused; --overwrite to start from the current text)"
        }
    };
    format!("file: {}{note}", path.display())
}

/// The version this agent last read for `id`, when the body being sent is the
/// scratch file for it. Any other path sends no version and gets today's
/// unconditional write — a sidecar fetched for different bytes must never be
/// attached to them.
fn scratch_version_for(id: u64, from_scratch_file: bool) -> Option<String> {
    if !from_scratch_file {
        return None;
    }
    let dir = agent_mem_dir(None)?;
    read_version_sidecar(&dir, &body_file_name(None, id))
}

/// Keep the scratch file honest after a successful write.
///
/// The invariant a read depends on is "the body file, when present, is what the
/// server held at the sidecar version". A write breaks that two ways:
///
/// - `update --file` sent exactly the file's bytes, so the file is still
///   current. Record the authoritative returned token, allowing repeated edits
///   across shared/staged version transitions without a re-read.
/// - Anything else (inline content, an explicit path, any `patch`) changed the
///   stored text without going through the file, so the local copy is now
///   stale. Drop it, and let the next `mem get` write a fresh one rather than
///   reporting the staleness as the agent's own unsaved edits.
fn reconcile_scratch_after_write(id: u64, sent_scratch_file: bool, version: Option<&str>) {
    if let Some(dir) = agent_mem_dir(None) {
        reconcile_scratch_in(&dir, id, sent_scratch_file, version);
    }
}

/// The body of `reconcile_scratch_after_write`, taking the directory rather
/// than reading it from the environment — a process-wide env var is not
/// something parallel tests can safely take turns with.
fn reconcile_scratch_in(dir: &Path, id: u64, sent_scratch_file: bool, version: Option<&str>) {
    let name = body_file_name(None, id);
    if let Some(version) =
        version.filter(|token| sent_scratch_file && valid_memory_version_token(token))
    {
        if write_private(&dir.join(version_sidecar_name(&name)), version).is_ok() {
            return;
        }
    }
    let _ = std::fs::remove_file(dir.join(&name));
    let _ = std::fs::remove_file(dir.join(version_sidecar_name(&name)));
}

/// Exact labelled merge boundaries are reserved for unresolved conflicts.
/// A bare setext underline (`=======`) is ordinary Markdown.
fn reject_conflict_markers(body: &str) -> Result<(), MemError> {
    if body
        .lines()
        .any(|line| matches!(line, "<<<<<<< current" | ">>>>>>> proposed"))
    {
        return Err(MemError::Usage(
            "unresolved memory conflict markers; resolve the file before retrying the write".into(),
        ));
    }
    Ok(())
}

/// Warn once, on stderr, when an inline body looks mis-escaped. Never blocks:
/// the write may well be exactly what was intended.
fn warn_escaped_newlines(source: ContentSource, body: &str) {
    if source == ContentSource::Inline && looks_like_escaped_newlines(body) {
        eprintln!(
            "mem: this body contains a literal \\n and no real newline — it will be stored as the \
             two characters, not a line break. Put the body in a file and pass --file instead."
        );
    }
}

/// A body that carries the two characters `\` `n` and no real newline is a
/// mis-escape, not prose: this is the exact shape of the writes that stored a
/// literal `\n`. A genuine multi-paragraph body always has real newlines.
fn looks_like_escaped_newlines(s: &str) -> bool {
    s.contains("\\n") && !s.contains('\n')
}

fn parse_args(mut args: Vec<String>) -> Result<Config, MemError> {
    let mut url = None;
    let mut project = None;
    let mut cleaned = Vec::new();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--url" => {
                i += 1;
                url = Some(
                    args.get(i)
                        .ok_or_else(|| MemError::Usage("--url requires a value".to_string()))?
                        .clone(),
                );
            }
            "--project" => {
                i += 1;
                project = Some(
                    args.get(i)
                        .ok_or_else(|| MemError::Usage("--project requires a value".to_string()))?
                        .clone(),
                );
            }
            "--help" | "-h" => {
                return Ok(Config {
                    url: String::new(),
                    project: None,
                    command: Command::Help,
                });
            }
            _ => cleaned.push(args[i].clone()),
        }
        i += 1;
    }
    args = cleaned;

    let command = match args.first().map(String::as_str) {
        None => Command::Search {
            query: None,
            kind: None,
            limit: None,
            skip: 0,
        },
        Some("search") => parse_search(&args[1..])?,
        Some("get") => {
            let (rest, overwrite) = take_bare_flag(&args[1..], "--overwrite", true);
            let refs = parse_refs(&rest, "get")?;
            Command::Get { refs, overwrite }
        }
        Some("kinds") => {
            if args.len() != 1 {
                return Err(MemError::Usage("usage: mem kinds".to_string()));
            }
            Command::Kinds
        }
        Some("projects") => {
            if args.len() != 1 {
                return Err(MemError::Usage("usage: mem projects".to_string()));
            }
            Command::Projects
        }
        Some("save") => parse_save(&args[1..])?,
        Some("update") => parse_update(&args[1..])?,
        Some("patch") => parse_patch(&args[1..])?,
        Some("rm") => {
            if args.len() != 2 {
                return Err(MemError::Usage("usage: mem rm <id>".to_string()));
            }
            Command::Rm {
                id: parse_id(&args[1])?,
            }
        }
        Some(_) => parse_search(&args)?,
    };

    if project.is_some() && matches!(&command, Command::Projects) {
        return Err(MemError::Usage(
            "mem projects lists every readable project; it takes no --project selector".to_string(),
        ));
    }
    if project.is_some()
        && matches!(
            &command,
            Command::Save { .. }
                | Command::Update { .. }
                | Command::Patch { .. }
                | Command::Rm { .. }
        )
    {
        return Err(MemError::Usage(
            "--project is read-only and cannot be used with memory mutations".to_string(),
        ));
    }
    if let Command::Get { refs, .. } = &command {
        let qualified: Vec<&str> = refs.iter().filter_map(|r| r.project.as_deref()).collect();
        if project.is_none() && !qualified.is_empty() && qualified.len() != refs.len() {
            return Err(MemError::Usage(
                "one get call cannot mix namespaced and host-project references".to_string(),
            ));
        }
        if qualified.windows(2).any(|w| w[0] != w[1]) {
            return Err(MemError::Usage(
                "one get call cannot mix project namespaces".to_string(),
            ));
        }
        if let (Some(explicit), Some(qualified)) = (project.as_deref(), qualified.first()) {
            if explicit != *qualified {
                return Err(MemError::Usage(
                    "namespaced memory ref conflicts with --project".to_string(),
                ));
            }
        }
    }
    let url = match command {
        Command::Help => String::new(),
        _ => mcp_endpoint(&url.or_else(env_url).ok_or(MemError::MissingUrl)?),
    };
    Ok(Config {
        url,
        project,
        command,
    })
}

fn parse_search(args: &[String]) -> Result<Command, MemError> {
    let mut kind = None;
    let mut limit = None;
    let mut skip = 0;
    let mut query = Vec::new();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-k" | "--kind" => {
                i += 1;
                kind = Some(required_value(args, i, "--kind")?.to_string());
            }
            "-n" | "--limit" => {
                i += 1;
                limit = Some(parse_u64(required_value(args, i, "--limit")?, "--limit")?);
            }
            "--skip" => {
                i += 1;
                skip = parse_u64(required_value(args, i, "--skip")?, "--skip")?;
            }
            other => query.push(other.to_string()),
        }
        i += 1;
    }
    Ok(Command::Search {
        query: if query.is_empty() {
            None
        } else {
            Some(query.join(" "))
        },
        kind,
        limit,
        skip,
    })
}

fn parse_save(args: &[String]) -> Result<Command, MemError> {
    let (args, bare_file) = take_bare_flag(args, "--file", false);
    let flags = parse_flags(&args, &[])?;
    let kind = flags.get("kind").cloned().ok_or_else(|| {
        MemError::Usage("usage: mem save --kind <k> --desc <d> [--content <t>]".to_string())
    })?;
    let description = flags
        .get("desc")
        .or_else(|| flags.get("description"))
        .cloned()
        .ok_or_else(|| {
            MemError::Usage("usage: mem save --kind <k> --desc <d> [--content <t>]".to_string())
        })?;
    if bare_file {
        return Err(MemError::Usage(
            "mem save --file needs a path — there is no memory id to derive one from".to_string(),
        ));
    }
    let (content, content_source, _) = resolve_body(&flags, false, None, Some(piped_content))?
        .ok_or_else(|| {
            MemError::Usage(
                "content required: pass --content <text>, --file <path>, or pipe markdown on stdin"
                    .to_string(),
            )
        })?;
    Ok(Command::Save {
        kind,
        description,
        content,
        content_source,
    })
}

fn parse_update(args: &[String]) -> Result<Command, MemError> {
    parse_update_with(args, piped_content)
}

/// `parse_update` with the stdin reader injected, so tests can prove which
/// argument shapes consult stdin at all.
///
/// Stdin is read only when it is the sole possible source of a body — no
/// `--desc` and no `--content`/`--file`. An agent shell's stdin is an open pipe
/// that never reaches EOF, so reading it for a description-only update would
/// block forever.
fn parse_update_with(
    args: &[String],
    read_stdin: impl FnOnce() -> Result<Option<String>, MemError>,
) -> Result<Command, MemError> {
    let id = args
        .first()
        .ok_or_else(|| {
            MemError::Usage(
                "usage: mem update <id> [--desc <d>] [--content <t>] --rationale <why>".to_string(),
            )
        })
        .and_then(|s| parse_id(s))?;
    let (rest, bare_file) = take_bare_flag(&args[1..], "--file", false);
    let flags = parse_flags(&rest, &[])?;
    let description = flags
        .get("desc")
        .or_else(|| flags.get("description"))
        .cloned();
    // Bare `--file` means "the file this agent just read for this id", which is
    // also the only path whose sidecar version describes the bytes being sent.
    let default_file = agent_mem_dir(None).map(|d| d.join(body_file_name(None, id)));
    let body = resolve_body(
        &flags,
        bare_file,
        default_file,
        description.is_none().then_some(read_stdin),
    )?;
    let (content, content_source, from_scratch_file) = match body {
        Some((c, src, is_default)) => (Some(c), Some(src), is_default),
        None => (None, None, false),
    };
    if description.is_none() && content.is_none() {
        return Err(MemError::Usage(
            "mem update needs --desc, --content, --file, or piped content".to_string(),
        ));
    }
    let rationale = flags
        .get("rationale")
        .or_else(|| flags.get("why"))
        .cloned()
        .ok_or_else(|| {
            MemError::Usage("mem update needs --rationale <why> (the changelog reason)".to_string())
        })?;
    Ok(Command::Update {
        id,
        description,
        content,
        content_source,
        from_scratch_file,
        rationale,
    })
}

fn parse_patch(args: &[String]) -> Result<Command, MemError> {
    let id = args
        .first()
        .ok_or_else(|| {
            MemError::Usage(
                "usage: mem patch <id> --replace <OLD> <NEW> --rationale <why>".to_string(),
            )
        })
        .and_then(|s| parse_id(s))?;
    let mut i = 1;
    let mut old_string = None;
    let mut new_string = None;
    let mut rationale = None;
    while i < args.len() {
        match args[i].as_str() {
            "--replace" => {
                i += 1;
                old_string = Some(required_value(args, i, "--replace OLD")?.to_string());
                // Consume the next token as NEW unless it is a known flag, so
                // `--replace OLD --rationale why` (NEW piped via stdin) works
                // while still allowing inline NEW text that begins with "--".
                match args.get(i + 1) {
                    Some(v) if v != "--rationale" && v != "--why" => {
                        i += 1;
                        new_string = Some(v.clone());
                    }
                    _ => {}
                }
            }
            "--rationale" | "--why" => {
                i += 1;
                rationale = Some(required_value(args, i, "--rationale")?.to_string());
            }
            other => {
                return Err(MemError::Usage(format!(
                    "unknown patch argument: {other}. mem patch does a literal region replace only — \
valid flags are --replace <OLD> [<NEW>] and --rationale <why>. To append or restructure content, use `mem update`."
                )));
            }
        }
        i += 1;
    }
    let old_string = old_string.ok_or_else(|| {
        MemError::Usage("usage: mem patch <id> --replace <OLD> <NEW> --rationale <why>".to_string())
    })?;
    let new_source = if new_string.is_some() {
        ContentSource::Inline
    } else {
        ContentSource::Stdin
    };
    let new_string = match new_string {
        Some(s) => s,
        None => piped_content()?.ok_or_else(|| {
            MemError::Usage(
                "mem patch needs NEW — pass it after --replace OLD, or pipe it on stdin. \
To delete the matched region, pass an explicit empty string: --replace OLD \"\""
                    .to_string(),
            )
        })?,
    };
    let rationale = rationale.ok_or_else(|| {
        MemError::Usage("mem patch needs --rationale <why> (the changelog reason)".to_string())
    })?;
    Ok(Command::Patch {
        id,
        old_string,
        new_string,
        new_source,
        rationale,
    })
}

/// Pull a valueless flag out of an argument list.
///
/// `parse_flags` demands a value for every `--flag`, so a bare `--file` or
/// `--overwrite` has to come out before it runs — the same strip `parse_args`
/// does for `--url`/`--project`, factored out rather than copied.
///
/// `always` distinguishes the two shapes. `--overwrite` never takes a value, so
/// it is stripped wherever it appears. `--file` takes an optional one, so it is
/// stripped ONLY when nothing follows it or the next token is another flag —
/// otherwise `--file /tmp/x.md` would lose its path to the positional check.
fn take_bare_flag(args: &[String], flag: &str, always: bool) -> (Vec<String>, bool) {
    let mut found = false;
    let mut kept = Vec::with_capacity(args.len());
    for (i, a) in args.iter().enumerate() {
        let bare =
            a == flag && (always || args.get(i + 1).is_none_or(|next| next.starts_with("--")));
        if bare {
            found = true;
        } else {
            kept.push(a.clone());
        }
    }
    (kept, found)
}

/// Resolve a write body from `--content`, `--file`, or piped stdin.
///
/// Precedence is explicit rather than positional: passing both `--content` and
/// `--file` is ambiguous about which one the author meant, so it is an error
/// instead of a silent winner. The file is read HERE, during parsing, so a bad
/// path fails before any MCP call is made. `read_stdin` is called only when it
/// is given and neither body flag is — `None` means stdin is not a body source
/// for this command.
fn resolve_body(
    flags: &HashMap<String, String>,
    bare_file: bool,
    default_file: Option<PathBuf>,
    read_stdin: Option<impl FnOnce() -> Result<Option<String>, MemError>>,
) -> Result<Option<(String, ContentSource, bool)>, MemError> {
    let inline = flags.get("content").cloned();
    let file_flag = flags.get("file").cloned();
    if inline.is_some() && (file_flag.is_some() || bare_file) {
        return Err(MemError::Usage(
            "pass --content or --file, not both — they are two ways to give the same body"
                .to_string(),
        ));
    }
    if let Some(c) = inline {
        return Ok(Some((c, ContentSource::Inline, false)));
    }
    if file_flag.is_some() || bare_file {
        let path = match file_flag {
            Some(p) => PathBuf::from(p),
            None => default_file.clone().ok_or_else(|| {
                MemError::Usage(
                    "--file needs a path here: UNC_AGENT_DIR or UNC_PROJECT_SLUG is unset, so there is no scratch \
                     file to default to"
                        .to_string(),
                )
            })?,
        };
        let is_default = default_file.as_deref() == Some(path.as_path());
        let body = read_body_file(&path)?;
        return Ok(Some((body, ContentSource::File, is_default)));
    }
    match read_stdin {
        Some(read) => Ok(read()?.map(|c| (c, ContentSource::Stdin, false))),
        None => Ok(None),
    }
}

fn parse_flags(args: &[String], positional: &[&str]) -> Result<HashMap<String, String>, MemError> {
    if !positional.is_empty() {
        return Err(MemError::Usage("internal parser error".to_string()));
    }
    let mut flags = HashMap::new();
    let mut i = 0;
    while i < args.len() {
        let key = args[i].strip_prefix("--").ok_or_else(|| {
            MemError::Usage(format!("unexpected positional argument: {}", args[i]))
        })?;
        i += 1;
        let value = args
            .get(i)
            .ok_or_else(|| MemError::Usage(format!("--{key} requires a value")))?;
        flags.insert(key.to_string(), value.clone());
        i += 1;
    }
    Ok(flags)
}

fn parse_refs(args: &[String], name: &str) -> Result<Vec<MemoryRef>, MemError> {
    if args.is_empty() {
        return Err(MemError::Usage(format!("usage: mem {name} <id> [<id>...]")));
    }
    args.iter().map(|s| parse_memory_ref(s)).collect()
}

fn parse_memory_ref(s: &str) -> Result<MemoryRef, MemError> {
    let trimmed = s.trim();
    if !trimmed.starts_with('#') {
        if let Some((project, id)) = trimmed.split_once('#') {
            if project.is_empty() || id.is_empty() || id.contains('#') {
                return Err(MemError::Usage(
                    "memory ref must be N, #N, memory://N, or <project>#N".to_string(),
                ));
            }
            return Ok(MemoryRef {
                project: Some(project.to_string()),
                id: parse_id(id)?,
            });
        }
    }
    Ok(MemoryRef {
        project: None,
        id: parse_id(trimmed)?,
    })
}

/// Parse a memory id, accepting the forms agents naturally paste from search
/// output and prose: a bare number (`42`), a `#`-prefixed number (`#42`), or a
/// memory URI. Surrounding whitespace is trimmed.
fn parse_id(s: &str) -> Result<u64, MemError> {
    let trimmed = s.trim();
    let without_scheme = trimmed.strip_prefix("memory://").unwrap_or(trimmed);
    let normalized = without_scheme.trim_start_matches('#');
    parse_u64(normalized, "id").and_then(|id| {
        if id == 0 {
            Err(MemError::Usage("id must be positive".to_string()))
        } else {
            Ok(id)
        }
    })
}

fn parse_u64(s: &str, label: &str) -> Result<u64, MemError> {
    s.parse::<u64>()
        .map_err(|_| MemError::Usage(format!("{label} must be an integer")))
}

fn required_value<'a>(args: &'a [String], idx: usize, flag: &str) -> Result<&'a str, MemError> {
    args.get(idx)
        .map(String::as_str)
        .ok_or_else(|| MemError::Usage(format!("{flag} requires a value")))
}

/// Read a body from stdin only when it is piped (not a TTY) and non-empty.
///
/// Reads until EOF, so callers reach it only when stdin is the sole possible
/// body source: an agent shell's stdin is a non-TTY pipe that may never close.
/// A redirected `/dev/null` or an empty pipe reads as `""`, which counts as "no
/// content provided" (None) rather than sending `content: ""` — which the
/// server rejects — or silently blanking a field.
fn piped_content() -> Result<Option<String>, MemError> {
    if io::stdin().is_terminal() {
        return Ok(None);
    }
    Ok(normalize_piped_body(read_stdin()?))
}

/// An empty or whitespace-only piped body counts as "no content provided".
/// Pure so the emptiness rule is unit-testable without touching real stdin.
fn normalize_piped_body(body: String) -> Option<String> {
    if body.trim().is_empty() {
        None
    } else {
        Some(body)
    }
}

fn read_stdin() -> Result<String, MemError> {
    let mut buf = String::new();
    io::stdin().read_to_string(&mut buf)?;
    Ok(buf)
}

fn env_url() -> Option<String> {
    ["UNC_MCP_PROXY_URL", "MEM_MCP_URL", "UNC_MCP_URL"]
        .iter()
        .find_map(|k| std::env::var(k).ok().filter(|v| !v.trim().is_empty()))
}

/// Resolve the JSON-RPC endpoint `mem` should POST to.
///
/// `mem` talks only to the built-in `unc` memory MCP server, which lives at the
/// `/mcp` path. The runtime per-agent proxy is **path-preserving** (it forwards
/// `<upstream_origin> + <incoming path>`), and `UNC_MCP_PROXY_URL` is set to the
/// bare proxy *base* (`http://127.0.0.1:<port>`, no path) for shell-native helpers.
/// A POST to that bare base therefore forwards to the control-plane app root (an
/// HTML login page), not `/mcp`. So append `/mcp` here.
///
/// Idempotent: a base already ending in `/mcp` (e.g. an explicit
/// `--url https://host/mcp`) is left unchanged, and a trailing slash is trimmed.
fn mcp_endpoint(base: &str) -> String {
    let trimmed = base.trim_end_matches('/');
    if trimmed.ends_with("/mcp") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/mcp")
    }
}

#[derive(Debug)]
struct ToolResponse {
    data: Value,
    version: Option<String>,
}

fn parse_version_token(value: &str) -> Option<String> {
    valid_memory_version_token(value).then(|| value.to_owned())
}

fn parse_tool_response(text: &str) -> Result<ToolResponse, MemError> {
    let (json, version) = match text.strip_prefix("version: ") {
        Some(rest) => {
            let (token, json) = rest.split_once('\n').ok_or_else(|| {
                MemError::InvalidResponse("missing tool result after version header".into())
            })?;
            (
                json.trim_start(),
                parse_version_token(token.trim_end_matches('\r')),
            )
        }
        None => (text, None),
    };
    let data = serde_json::from_str(json)
        .map_err(|_| MemError::InvalidResponse("invalid JSON tool result".into()))?;
    Ok(ToolResponse { data, version })
}

async fn call_tool(url: &str, name: &str, arguments: Value) -> Result<ToolResponse, MemError> {
    let text = call_tool_text(url, name, arguments).await?;
    parse_tool_response(&text)
}

async fn remove_memory(
    url: &str,
    id: u64,
    scratch_dir: Option<&Path>,
) -> Result<ToolResponse, MemError> {
    let mut args = json!({ "id": id });
    if let Some(version) =
        scratch_dir.and_then(|dir| read_version_sidecar(dir, &body_file_name(None, id)))
    {
        args["version"] = Value::String(version);
    }
    let response = call_tool(url, "delete_memory", args).await?;
    if let Some(dir) = scratch_dir {
        reconcile_scratch_in(dir, id, false, None);
    }
    Ok(response)
}

/// `Bearer <UNC_MCP_PROXY_TOKEN>`: the agent's MCP proxy rejects requests
/// without it.
fn proxy_authorization(token: Option<String>) -> Option<String> {
    token
        .map(|token| token.trim().to_string())
        .filter(|token| !token.is_empty())
        .map(|token| format!("Bearer {token}"))
}

async fn call_tool_text(url: &str, name: &str, arguments: Value) -> Result<String, MemError> {
    let authorization = proxy_authorization(std::env::var("UNC_MCP_PROXY_TOKEN").ok());
    call_tool_text_with(url, authorization.as_deref(), name, arguments).await
}

async fn call_tool_text_with(
    url: &str,
    authorization: Option<&str>,
    name: &str,
    arguments: Value,
) -> Result<String, MemError> {
    let body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": name,
            "arguments": arguments,
        },
    });
    let mut request =
        unc_runtime::http_timeouts::finite_client(unc_runtime::http_timeouts::MCP_RPC_TIMEOUT)?
            .post(url)
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", PROTOCOL_VERSION)
            .header("x-unc-client", "mem");
    if let Some(value) = authorization {
        request = request.header("authorization", value);
    }
    let resp = request.json(&body).send().await?;
    let status = resp.status();
    let body = resp.text().await?;
    if !status.is_success() {
        let message = serde_json::from_str::<Value>(&body)
            .ok()
            .as_ref()
            .and_then(server_error_message)
            .unwrap_or("request rejected")
            .to_string();
        return Err(MemError::Status { status, message });
    }
    let value: Value = serde_json::from_str(&body)
        .map_err(|_| MemError::InvalidResponse("response is not JSON".into()))?;
    if let Some(err) = value.get("error") {
        let message = server_error_message(err).unwrap_or("unknown MCP error");
        return Err(MemError::Mcp(message.to_string()));
    }
    let result = value
        .get("result")
        .ok_or_else(|| MemError::InvalidResponse("missing result".into()))?;
    let text = result
        .get("content")
        .and_then(Value::as_array)
        .and_then(|c| c.first())
        .and_then(|c| c.get("text"))
        .and_then(Value::as_str)
        .ok_or_else(|| MemError::InvalidResponse("missing text tool result".into()))?;
    if result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        let message = serde_json::from_str::<Value>(text)
            .ok()
            .as_ref()
            .and_then(server_error_message)
            .unwrap_or("tool request failed")
            .to_string();
        return Err(MemError::Mcp(message));
    }
    Ok(text.to_string())
}

/// Extract a diagnostic without displaying the server's response payload.
fn server_error_message(value: &Value) -> Option<&str> {
    value
        .get("message")
        .and_then(Value::as_str)
        .or_else(|| value.get("error").and_then(Value::as_str))
        .or_else(|| value.pointer("/error/message").and_then(Value::as_str))
        .or_else(|| value.as_str())
}

fn render_search(data: &Value) -> Result<(), MemError> {
    for line in search_lines(data)? {
        println!("{line}");
    }
    Ok(())
}

/// Build the rendered lines for a `memory_search` response: one
/// `id  [kind]  description` line per hit, plus an indented
/// `↳ matched: <snippet>` line when the hit carries a non-empty `matchedChunk`
/// (embedding-mode chunk-driven hits). Returned as a Vec so it's unit-testable.
fn search_lines(data: &Value) -> Result<Vec<String>, MemError> {
    let memories = data
        .get("memories")
        .and_then(Value::as_array)
        .ok_or_else(|| MemError::InvalidResponse("missing memories array".into()))?;
    let mut lines = Vec::new();
    for m in memories {
        let id = m
            .get("ref")
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .unwrap_or_else(|| m.get("id").and_then(Value::as_u64).unwrap_or(0).to_string());
        let kind = m.get("kind").and_then(Value::as_str).unwrap_or("?");
        let desc = m.get("description").and_then(Value::as_str).unwrap_or("");
        lines.push(format!("{id}  [{kind}]  {}", one_line(desc)));
        if let Some(chunk) = m.get("matchedChunk").and_then(Value::as_str) {
            if !chunk.trim().is_empty() {
                lines.push(format!("      ↳ matched: {}", one_line(chunk)));
            }
        }
    }
    Ok(lines)
}

fn render_kinds(data: &Value) -> Result<(), MemError> {
    let kinds = data
        .get("kinds")
        .and_then(Value::as_array)
        .ok_or_else(|| MemError::InvalidResponse("missing kinds array".into()))?;
    for k in kinds {
        println!("{}", kind_line(k));
    }
    Ok(())
}

/// One line per readable project. The host is named as such, and a linked
/// project with memory OFF is listed rather than omitted: "not readable from
/// here" is the answer to "why did `mem --project x` refuse", which is the
/// question this command exists to settle.
fn render_projects(data: &Value) -> Result<(), MemError> {
    let projects = data
        .get("projects")
        .and_then(Value::as_array)
        .ok_or_else(|| MemError::InvalidResponse("missing projects array".into()))?;
    for p in projects {
        println!("{}", project_line(p));
    }
    Ok(())
}

fn project_line(project: &Value) -> String {
    let slug = project.get("slug").and_then(Value::as_str).unwrap_or("?");
    let on = project.get("memory").and_then(Value::as_str) == Some("on");
    let is_host = project
        .get("host")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    match (is_host, on) {
        (true, true) => format!("{slug} (this project) — memory on"),
        (true, false) => format!("{slug} (this project) — memory off"),
        (false, true) => format!(
            "{slug} — memory on; read with `mem --project {slug} <query>` or `mem get {slug}#42`"
        ),
        (false, false) => format!("{slug} — memory off; not readable from here"),
    }
}

fn kind_line(kind: &Value) -> String {
    let name = kind.get("name").and_then(Value::as_str).unwrap_or("?");
    let desc = kind
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or("");
    match kind.get("project").and_then(Value::as_str) {
        Some(project) => format!("{project}/{name} — {}", one_line(desc)),
        None => format!("{name} — {}", one_line(desc)),
    }
}

fn render_write_result(verb: &str, target_id: Option<u64>, data: &Value) -> Result<(), MemError> {
    for line in write_result_lines(verb, target_id, data) {
        println!("{line}");
    }
    Ok(())
}

fn write_result_lines(verb: &str, target_id: Option<u64>, data: &Value) -> Vec<String> {
    let mut lines = vec![write_result_line(verb, target_id, data)];
    if let Some(warnings) = data.get("warnings").and_then(Value::as_array) {
        for warning in warnings {
            if let Some(w) = warning.as_str() {
                lines.push(format!("warning: {w}"));
            }
        }
    }

    let Some(suggestions) = data.get("suggestions").and_then(Value::as_array) else {
        return lines;
    };
    if suggestions.is_empty() {
        return lines;
    }

    lines.push(String::new());
    lines.push(format!(
        "incoming link candidates (link those memories to the {verb} one if relevant)"
    ));
    for suggestion in suggestions {
        let id = suggestion.get("id").and_then(Value::as_u64).unwrap_or(0);
        let region = suggestion
            .get("region")
            .and_then(Value::as_str)
            .unwrap_or("");
        lines.push(format!("{id}  {}", one_line(region)));
    }
    lines
}

fn write_result_line(verb: &str, target_id: Option<u64>, data: &Value) -> String {
    if let Some(reference) = data.get("ref").and_then(Value::as_str) {
        format!("{verb} memory {reference}")
    } else if let Some(id) = data.get("id").and_then(Value::as_u64) {
        format!("{verb} memory {id}")
    } else if let Some(id) = target_id {
        format!("{verb} memory {id}")
    } else {
        verb.to_string()
    }
}

fn one_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn print_help() {
    println!(
        r##"mem - shell-native memory CLI

USAGE
  mem [--project <slug>] [search] [QUERY...] [-k <kind>] [-n <limit>] [--skip <n>]
  mem [--project <slug>] get <id> [<id>...] [--overwrite]
  mem [--project <slug>] kinds
  mem projects
  mem save --kind <k> --desc <d> (--content <t> | --file <path>)
  mem update <id> [--desc <d>] [--content <t> | --file [<path>]] --rationale <why>
  mem patch <id> --replace <OLD> <NEW> --rationale <why>
  mem rm <id>

  Read ids may be given as N, #N, memory://N, or a linked-project ref such as be#42.
  --project and namespaced refs are read-only; mutations always target the host project.
  `mem projects` lists every project you can read. Another project's memories
  never appear in a default search — you have to name the project.
  Without -n, search returns the project's default number of results
  (its search_maxResults setting); -n <limit> asks for up to <limit> (max 100).

CONSTRAINTS
  - content: <=4096 chars. Keep memories atomic — prefer to compact existing
    memories, split larger knowledge into multiple linked memories otherwise.
  - description: <=200 chars, a one-line summary.
  - No field may reference a specific task number (e.g. "task 12", "task_12",
    "#12") — memories hold timeless knowledge.

EDITING A MEMORY
  `mem get <id>` writes the memory's raw body into your agent project memory dir and
  names the file back to you on the `file:` header line. Edit that file, then:

      mem get 42
      <edit the path printed by mem get>
      mem update 42 --file --rationale "why"

  Bare `--file` means that file. This is the way to change anything longer than
  a line: a multi-paragraph body passed as a quoted shell argument is how a
  literal \n ends up stored as two characters instead of a line break.

  `mem get` never overwrites a file you have edited — pass --overwrite to
  discard your edits and start from the current stored text. A write is refused
  if the memory changed since you read it; re-read and re-apply.

  The `chars:` header line is your remaining budget against the 4096 cap.

WORKFLOW
  - Read before you write: `mem get <id>` is required before `update`, `patch`,
    or `rm` (loads the memory so edits match the current text).
  - update/patch require --rationale <why> (the changelog reason).
  - Reference other memories inline in content with [text](memory://N) or bare
    memory://N — connections are derived automatically.

EDITING DESCRIPTION vs CONTENT
  mem update changes whichever fields you pass. Pass --desc alone to edit only
  the description; pass --file, --content, or piped stdin alone to replace only
  the body (--content and --file together is an error — pick one). --desc never
  reads stdin: piped stdin is the body only when neither --desc nor a body flag
  is given, so to change both pass --desc with --file or --content. An empty
  piped body is treated as "no content".
  mem patch edits content only — a literal single-occurrence replace of OLD with
  NEW (Edit-tool semantics). It fails if OLD is absent or matches more than once
  (add surrounding context to disambiguate). There is no append/insert — use
  `mem update` to add content. It cannot change the description; use
  `mem update --desc <d>` for that. To delete a region, pass an explicit empty
  NEW: `mem patch <id> --replace "OLD" "" --rationale <why>`.

EXAMPLES
  mem audit log tracing -k arch -n 5
  mem get 42
  mem get memory://42 43
  mem update 42 --file --rationale "fold in the retention rules"
  mem save --kind convention --desc "How we name tRPC routers" --file /tmp/body.md
  echo "long markdown body" | mem save --kind arch --desc "Search pipeline"
  mem update 42 --desc "Clearer summary" --rationale "tighten wording"
  mem patch 42 --replace "old phrase" "new phrase" --rationale "fix typo"
  mem rm 42

CONFIG
  Uses UNC_MCP_PROXY_URL by default. Override with --url <url>.
"##
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn tool_calls_carry_the_proxy_bearer() {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let record = seen.clone();
        let app = axum::Router::new().fallback(move |headers: axum::http::HeaderMap| {
            let record = record.clone();
            async move {
                record.lock().unwrap().push(
                    headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or_default()
                        .to_string(),
                );
                (axum::http::StatusCode::FORBIDDEN, "")
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/mcp", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.ok();
        });
        let authorization = proxy_authorization(Some("tok".into()));
        let _ = call_tool_text_with(&url, authorization.as_deref(), "x", json!({})).await;
        assert_eq!(*seen.lock().unwrap(), vec!["Bearer tok".to_string()]);
        assert_eq!(proxy_authorization(Some(" ".into())), None);
        server.abort();
    }

    #[tokio::test]
    async fn server_failures_never_display_response_payloads() {
        use axum::http::StatusCode;

        let failure = |text: &str| {
            json!({"result": {"isError": true, "content": [{"type": "text", "text": text}]}})
                .to_string()
        };
        let cases = [
            (
                StatusCode::FORBIDDEN,
                json!({"error": {"message": "access denied"}, "private": "secret"}).to_string(),
                "access denied",
            ),
            (
                StatusCode::BAD_GATEWAY,
                json!({"private": "secret"}).to_string(),
                "request rejected",
            ),
            (StatusCode::OK, "{secret".into(), "response is not JSON"),
            (
                StatusCode::OK,
                json!({"private": "secret"}).to_string(),
                "missing result",
            ),
            (
                StatusCode::OK,
                json!({"result": {"private": "secret"}}).to_string(),
                "missing text tool result",
            ),
            (
                StatusCode::OK,
                json!({"error": {"message": "retry later", "private": "secret"}}).to_string(),
                "retry later",
            ),
            (
                StatusCode::OK,
                failure(r#"{"message":"conflict","private":"secret"}"#),
                "conflict",
            ),
            (
                StatusCode::OK,
                failure(r#"{"error":"refused","private":"secret"}"#),
                "refused",
            ),
            (
                StatusCode::OK,
                failure(r#"{"private":"secret"}"#),
                "tool request failed",
            ),
            (StatusCode::OK, failure("{secret"), "tool request failed"),
        ];
        for (status, body, expected) in cases {
            let app = axum::Router::new().fallback(move || {
                let body = body.clone();
                async move { (status, body) }
            });
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/mcp", listener.local_addr().unwrap());
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let diagnostic = call_tool_text_with(&url, None, "x", json!({}))
                .await
                .unwrap_err()
                .to_string();
            server.abort();
            assert!(diagnostic.contains(expected), "{diagnostic}");
            assert!(!diagnostic.contains("secret"), "{diagnostic}");
            assert!(!diagnostic.contains('{'), "{diagnostic}");
        }
    }

    #[test]
    fn malformed_listing_payloads_have_fixed_diagnostics() {
        let payload = json!({"private": "secret"});
        for error in [
            render_search(&payload).unwrap_err(),
            render_kinds(&payload).unwrap_err(),
            render_projects(&payload).unwrap_err(),
        ] {
            let diagnostic = error.to_string();
            assert!(diagnostic.contains("missing"));
            assert!(!diagnostic.contains("secret"));
            assert!(!diagnostic.contains('{'));
        }
    }

    // ── body files ────────────────────────────────────────────────────────

    fn tmpdir() -> tempfile::TempDir {
        tempfile::tempdir().expect("tempdir")
    }

    /// After `update --file` the file still matches the server and only the
    /// version moved, so a second edit-and-submit must work without a re-read.
    #[test]
    fn a_scratch_file_write_advances_the_version_and_keeps_the_file() {
        let d = tmpdir();
        sync_body_file(d.path(), "42.md", "body", Some("7"), false).unwrap();

        reconcile_scratch_in(d.path(), 42, true, Some("sStage1.1"));

        assert_eq!(
            read_version_sidecar(d.path(), "42.md"),
            Some("sStage1.1".into())
        );
        assert_eq!(
            std::fs::read_to_string(d.path().join("42.md")).unwrap(),
            "body"
        );
    }

    /// A patch (or an inline update) changed the stored text without going
    /// through the file, so the local copy is stale and must not be reported as
    /// the agent's own unsaved edits on the next read.
    #[test]
    fn a_write_that_bypassed_the_file_drops_the_stale_copy() {
        let d = tmpdir();
        sync_body_file(d.path(), "42.md", "body", Some("7"), false).unwrap();

        reconcile_scratch_in(d.path(), 42, false, Some("sStage1.1"));

        assert!(!d.path().join("42.md").exists());
        assert_eq!(read_version_sidecar(d.path(), "42.md"), None);
    }

    #[test]
    fn body_file_name_separates_host_and_namespaced_refs() {
        assert_eq!(body_file_name(None, 42), "42.md");
        assert_eq!(body_file_name(Some("be"), 42), "42.md");
    }

    #[test]
    fn sync_writes_the_body_and_records_the_version() {
        let d = tmpdir();
        let out = sync_body_file(d.path(), "42.md", "hello", Some("7"), false).unwrap();
        assert_eq!(out, SyncOutcome::Wrote);
        assert_eq!(
            std::fs::read_to_string(d.path().join("42.md")).unwrap(),
            "hello"
        );
        assert_eq!(read_version_sidecar(d.path(), "42.md"), Some("7".into()));
    }

    #[cfg(unix)]
    #[test]
    fn body_file_is_private() {
        use std::os::unix::fs::PermissionsExt as _;
        let d = tmpdir();
        sync_body_file(d.path(), "42.md", "hello", Some("1"), false).unwrap();
        let mode = std::fs::metadata(d.path().join("42.md"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[test]
    fn re_reading_an_untouched_file_is_a_no_op() {
        let d = tmpdir();
        sync_body_file(d.path(), "42.md", "hello", Some("7"), false).unwrap();
        let out = sync_body_file(d.path(), "42.md", "hello", Some("7"), false).unwrap();
        assert_eq!(out, SyncOutcome::Unchanged);
    }

    /// Local edits survive a re-read. Losing them would cost the agent real
    /// work; the actual write race is settled server-side by the CAS.
    #[test]
    fn local_edits_are_kept_when_nothing_moved_server_side() {
        let d = tmpdir();
        sync_body_file(d.path(), "42.md", "hello", Some("7"), false).unwrap();
        std::fs::write(d.path().join("42.md"), "hello, edited").unwrap();

        let out = sync_body_file(d.path(), "42.md", "hello", Some("7"), false).unwrap();
        assert_eq!(out, SyncOutcome::KeptLocalEdits);
        assert_eq!(
            std::fs::read_to_string(d.path().join("42.md")).unwrap(),
            "hello, edited"
        );
    }

    /// The stale-write case: the agent edited the file AND someone else moved
    /// the memory on. The edit is kept and the sidecar is NOT advanced, so the
    /// write that follows quotes the old version and the server refuses it.
    #[test]
    fn local_edits_are_kept_and_the_version_is_not_advanced_when_the_memory_moved() {
        let d = tmpdir();
        sync_body_file(d.path(), "42.md", "hello", Some("7"), false).unwrap();
        std::fs::write(d.path().join("42.md"), "hello, edited").unwrap();

        let out =
            sync_body_file(d.path(), "42.md", "hello from elsewhere", Some("9"), false).unwrap();
        assert_eq!(out, SyncOutcome::KeptLocalEditsVersionMoved);
        assert_eq!(
            std::fs::read_to_string(d.path().join("42.md")).unwrap(),
            "hello, edited"
        );
        assert_eq!(read_version_sidecar(d.path(), "42.md"), Some("7".into()));
    }

    #[test]
    fn overwrite_discards_local_edits_and_resets_the_version() {
        let d = tmpdir();
        sync_body_file(d.path(), "42.md", "hello", Some("7"), false).unwrap();
        std::fs::write(d.path().join("42.md"), "hello, edited").unwrap();

        let out =
            sync_body_file(d.path(), "42.md", "hello from elsewhere", Some("9"), true).unwrap();
        assert_eq!(out, SyncOutcome::Wrote);
        assert_eq!(
            std::fs::read_to_string(d.path().join("42.md")).unwrap(),
            "hello from elsewhere"
        );
        assert_eq!(read_version_sidecar(d.path(), "42.md"), Some("9".into()));
    }

    /// The whole point is that the body survives the round trip untouched —
    /// trailing newline and all, since that is what the shell path mangled.
    #[test]
    fn round_trip_is_byte_exact() {
        let d = tmpdir();
        let body = "# Título — 概要\n\n- a\n- b\n\ntrailing newline follows\n";
        sync_body_file(d.path(), "42.md", body, Some("1"), false).unwrap();
        let back = read_body_file(&d.path().join("42.md")).unwrap();
        assert_eq!(back, body);
    }

    #[test]
    fn reading_a_missing_body_file_is_an_error() {
        let d = tmpdir();
        let err = read_body_file(&d.path().join("nope.md")).unwrap_err();
        assert!(matches!(err, MemError::Usage(_)), "unexpected: {err}");
    }

    // ── header parsing ────────────────────────────────────────────────────

    const PAYLOAD: &str =
        "id: 42\nkind: arch\ndescription: d\nlinked_by: NONE\nversion: 7\nchars: 5/4096\n\nhello";

    #[test]
    fn split_returns_the_body_byte_identical() {
        let (header, body) = split_memory_header(PAYLOAD);
        assert!(header.starts_with("id: 42"));
        assert_eq!(body, "hello");
    }

    #[test]
    fn split_tolerates_a_payload_with_no_blank_line() {
        let (header, body) = split_memory_header("id: 42");
        assert_eq!(header, "id: 42");
        assert_eq!(body, "");
    }

    /// The version is plumbing: parsed out here and never printed.
    #[test]
    fn take_version_line_removes_it_and_returns_the_token() {
        let (header, version) = take_version_line(split_memory_header(PAYLOAD).0);
        assert_eq!(version.as_deref(), Some("7"));
        assert!(!header.contains("version"));
        assert!(header.contains("chars: 5/4096"));
        assert!(header.contains("linked_by: NONE"));
    }

    #[test]
    fn take_version_line_is_a_no_op_without_the_line() {
        let header = "id: 42\nkind: arch";
        let (kept, version) = take_version_line(header);
        assert_eq!(version, None);
        assert_eq!(kept, header);
    }

    #[test]
    fn the_file_line_names_the_absolute_path() {
        let path = Path::new("/agents/a/project/mem/42.md");
        let line = file_header_line(SyncOutcome::Wrote, path);
        assert_eq!(line, "file: /agents/a/project/mem/42.md");

        let kept = file_header_line(SyncOutcome::KeptLocalEdits, path);
        assert!(kept.contains("kept your edits"));
        let moved = file_header_line(SyncOutcome::KeptLocalEditsVersionMoved, path);
        assert!(moved.contains("changed since you read it"));
    }

    // ── escaped newlines ──────────────────────────────────────────────────

    #[test]
    fn escaped_newlines_are_detected_only_in_single_line_bodies() {
        assert!(looks_like_escaped_newlines("a.\\n\\nb"));
        // A real multi-paragraph body is never flagged, even when it also
        // documents the escape itself.
        assert!(!looks_like_escaped_newlines("a.\n\nb"));
        assert!(!looks_like_escaped_newlines(
            "uses \\n as a separator\nand wraps"
        ));
        assert!(!looks_like_escaped_newlines("plain prose"));
    }

    // ── flag parsing ──────────────────────────────────────────────────────

    #[test]
    fn get_takes_a_bare_overwrite_flag() {
        match parse(&["--url", "http://127.0.0.1:1234", "get", "42", "--overwrite"]) {
            Command::Get { refs, overwrite } => {
                assert_eq!(refs.len(), 1);
                assert!(overwrite);
            }
            other => panic!("unexpected command: {other:?}"),
        }
        match parse(&["--url", "http://127.0.0.1:1234", "get", "42"]) {
            Command::Get { overwrite, .. } => assert!(!overwrite),
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn content_and_file_together_are_rejected() {
        let err = parse_args(
            [
                "--url",
                "http://127.0.0.1:1234",
                "update",
                "42",
                "--content",
                "x",
                "--file",
                "/tmp/x.md",
                "--rationale",
                "why",
            ]
            .iter()
            .map(|s| s.to_string())
            .collect::<Vec<_>>(),
        )
        .expect_err("must reject");
        assert!(err.to_string().contains("not both"), "unexpected: {err}");
    }

    #[test]
    fn update_reads_the_body_from_an_explicit_file() {
        let d = tmpdir();
        let path = d.path().join("body.md");
        std::fs::write(&path, "from a file").unwrap();
        match parse(&[
            "--url",
            "http://127.0.0.1:1234",
            "update",
            "42",
            "--file",
            path.to_str().unwrap(),
            "--rationale",
            "why",
        ]) {
            Command::Update {
                content,
                content_source,
                from_scratch_file,
                ..
            } => {
                assert_eq!(content.as_deref(), Some("from a file"));
                assert_eq!(content_source, Some(ContentSource::File));
                // Not the scratch file for this id, so no version is attached.
                assert!(!from_scratch_file);
            }
            other => panic!("unexpected command: {other:?}"),
        }
    }

    fn update_with(
        args: &[&str],
        read_stdin: impl FnOnce() -> Result<Option<String>, MemError>,
    ) -> (Option<String>, Option<String>, Option<ContentSource>) {
        let args = args.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        match parse_update_with(&args, read_stdin).expect("parse") {
            Command::Update {
                description,
                content,
                content_source,
                ..
            } => (description, content, content_source),
            other => panic!("unexpected command: {other:?}"),
        }
    }

    fn stdin_must_not_be_read() -> Result<Option<String>, MemError> {
        panic!("stdin must not be read")
    }

    /// An agent shell's stdin is an open pipe that never reaches EOF, so a
    /// description-only update that reads it blocks forever.
    #[test]
    fn update_with_only_desc_never_reads_stdin() {
        for flag in ["--desc", "--description"] {
            assert_eq!(
                update_with(
                    &["5", flag, "x", "--rationale", "y"],
                    stdin_must_not_be_read
                ),
                (Some("x".to_string()), None, None),
                "{flag}"
            );
        }
    }

    #[test]
    fn update_without_desc_or_body_flag_reads_the_piped_body() {
        assert_eq!(
            update_with(&["5", "--rationale", "y"], || Ok(Some("body".to_string()))),
            (None, Some("body".to_string()), Some(ContentSource::Stdin))
        );
    }

    #[test]
    fn update_with_desc_and_a_body_flag_sends_both_without_stdin() {
        assert_eq!(
            update_with(
                &[
                    "5",
                    "--desc",
                    "x",
                    "--content",
                    "inline",
                    "--rationale",
                    "y"
                ],
                stdin_must_not_be_read
            ),
            (
                Some("x".to_string()),
                Some("inline".to_string()),
                Some(ContentSource::Inline)
            )
        );
        let d = tmpdir();
        let path = d.path().join("body.md");
        std::fs::write(&path, "from a file").unwrap();
        assert_eq!(
            update_with(
                &[
                    "5",
                    "--desc",
                    "x",
                    "--file",
                    path.to_str().unwrap(),
                    "--rationale",
                    "y"
                ],
                stdin_must_not_be_read
            ),
            (
                Some("x".to_string()),
                Some("from a file".to_string()),
                Some(ContentSource::File)
            )
        );
    }

    /// A bad path must fail during parsing, before the URL is even resolved —
    /// no MCP call is made for a body that does not exist.
    #[test]
    fn update_with_an_unreadable_file_fails_before_any_call() {
        let err = parse_args(
            [
                "--url",
                "http://127.0.0.1:1234",
                "update",
                "42",
                "--file",
                "/nonexistent/definitely/not/here.md",
                "--rationale",
                "why",
            ]
            .iter()
            .map(|s| s.to_string())
            .collect::<Vec<_>>(),
        )
        .expect_err("must reject");
        assert!(err.to_string().contains("cannot read"), "unexpected: {err}");
    }

    #[test]
    fn save_requires_a_path_for_file() {
        let err = parse_args(
            [
                "--url",
                "http://127.0.0.1:1234",
                "save",
                "--kind",
                "arch",
                "--desc",
                "d",
                "--file",
            ]
            .iter()
            .map(|s| s.to_string())
            .collect::<Vec<_>>(),
        )
        .expect_err("must reject");
        assert!(
            err.to_string().contains("needs a path"),
            "unexpected: {err}"
        );
    }

    #[test]
    fn take_bare_flag_strips_only_the_named_flag() {
        let args: Vec<String> = ["42", "--overwrite", "43"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let (kept, found) = take_bare_flag(&args, "--overwrite", true);
        assert!(found);
        assert_eq!(kept, vec!["42".to_string(), "43".to_string()]);

        let (kept, found) = take_bare_flag(&args, "--file", false);
        assert!(!found);
        assert_eq!(kept.len(), 3);
    }

    /// `--file <path>` must survive the bare-flag strip — the path is not a
    /// stray positional.
    #[test]
    fn take_bare_flag_leaves_a_flag_that_has_a_value() {
        let with_value: Vec<String> = ["--file", "/tmp/x.md", "--rationale", "why"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let (kept, found) = take_bare_flag(&with_value, "--file", false);
        assert!(!found, "--file /tmp/x.md is not bare");
        assert_eq!(kept, with_value);

        let bare: Vec<String> = ["--file", "--rationale", "why"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let (kept, found) = take_bare_flag(&bare, "--file", false);
        assert!(found);
        assert_eq!(kept, vec!["--rationale".to_string(), "why".to_string()]);

        let trailing: Vec<String> = ["42", "--file"].iter().map(|s| s.to_string()).collect();
        let (kept, found) = take_bare_flag(&trailing, "--file", false);
        assert!(found);
        assert_eq!(kept, vec!["42".to_string()]);
    }

    fn parse(args: &[&str]) -> Command {
        parse_args(args.iter().map(|s| s.to_string()).collect::<Vec<_>>())
            .expect("parse")
            .command
    }

    #[test]
    fn bare_words_default_to_search() {
        match parse(&["--url", "http://127.0.0.1:1234", "audit", "log", "-n", "5"]) {
            Command::Search {
                query, limit, kind, ..
            } => {
                assert_eq!(query.as_deref(), Some("audit log"));
                assert_eq!(limit, Some(5));
                assert_eq!(kind, None);
            }
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn search_without_limit_defers_to_project_default() {
        for args in [
            &["--url", "http://127.0.0.1:1234"][..],
            &["--url", "http://127.0.0.1:1234", "search", "audit"][..],
        ] {
            match parse(args) {
                Command::Search { limit, .. } => assert_eq!(limit, None),
                other => panic!("unexpected command: {other:?}"),
            }
        }
    }

    #[test]
    fn matching_first_token_is_subcommand() {
        match parse(&["--url", "http://127.0.0.1:1234", "get", "42", "43"]) {
            Command::Get { refs, .. } => assert_eq!(
                refs,
                vec![
                    MemoryRef {
                        project: None,
                        id: 42
                    },
                    MemoryRef {
                        project: None,
                        id: 43
                    },
                ]
            ),
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn search_lines_renders_matched_chunk_when_present() {
        let data = json!({
            "memories": [
                { "id": 7, "kind": "entity", "description": "Pooling config" },
                {
                    "id": 8,
                    "kind": "arch",
                    "description": "Widget pipeline",
                    "matchedChunk": "tune the database connection pool size"
                }
            ]
        });
        let lines = search_lines(&data).expect("search_lines");
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[0], "7  [entity]  Pooling config");
        assert_eq!(lines[1], "8  [arch]  Widget pipeline");
        assert_eq!(
            lines[2],
            "      ↳ matched: tune the database connection pool size"
        );
    }

    #[test]
    fn search_lines_skips_empty_or_absent_matched_chunk() {
        let data = json!({
            "memories": [
                { "id": 1, "kind": "entity", "description": "No chunk" },
                { "id": 2, "kind": "entity", "description": "Blank chunk", "matchedChunk": "   " }
            ]
        });
        let lines = search_lines(&data).expect("search_lines");
        assert_eq!(
            lines,
            vec![
                "1  [entity]  No chunk".to_string(),
                "2  [entity]  Blank chunk".to_string(),
            ]
        );
    }

    #[test]
    fn projected_refs_and_projects_are_rendered() {
        let lines = search_lines(&json!({
            "memories": [{ "id": 42, "ref": "be#42", "kind": "arch", "description": "Pipeline" }]
        }))
        .expect("search_lines");
        assert_eq!(lines[0], "be#42  [arch]  Pipeline");
        assert_eq!(
            kind_line(&json!({ "name": "arch", "description": "Architecture", "project": "be" })),
            "be/arch — Architecture"
        );
        assert_eq!(
            write_result_line("saved", None, &json!({ "id": 42, "ref": "host#42" })),
            "saved memory host#42"
        );
        assert_eq!(
            write_result_line("saved", None, &json!({ "id": 42 })),
            "saved memory 42"
        );
    }

    #[test]
    fn write_result_uses_required_target_id_when_response_does_not_echo_it() {
        assert_eq!(
            write_result_line("updated", Some(7), &json!({ "ok": true })),
            "updated memory 7"
        );
        assert_eq!(
            write_result_line("deleted", Some(8), &json!({ "ok": true })),
            "deleted memory 8"
        );
        assert_eq!(
            write_result_line("patched", Some(7), &json!({ "id": 42, "ref": "host#42" })),
            "patched memory host#42"
        );
    }

    #[test]
    fn patch_result_confirms_success_and_identifies_incoming_link_candidates() {
        let lines = write_result_lines(
            "patched",
            Some(7),
            &json!({
                "ok": true,
                "warnings": ["no_references"],
                "suggestions": [
                    { "id": 18, "region": "connection\n pool sizing" },
                    { "id": 23, "region": "fallback behavior" }
                ]
            }),
        );

        assert_eq!(
            lines,
            vec![
                "patched memory 7",
                "warning: no_references",
                "",
                "incoming link candidates (link those memories to the patched one if relevant)",
                "18  connection pool sizing",
                "23  fallback behavior",
            ]
        );
    }

    #[test]
    fn patch_result_without_suggestions_is_only_the_confirmation() {
        let lines = write_result_lines("patched", Some(7), &json!({ "ok": true }));
        assert_eq!(lines, vec!["patched memory 7"]);
    }

    #[test]
    fn patch_reads_replacement_argument() {
        match parse(&[
            "--url",
            "http://127.0.0.1:1234",
            "patch",
            "7",
            "--replace",
            "old",
            "new",
            "--rationale",
            "clarify wording",
        ]) {
            Command::Patch {
                id,
                old_string,
                new_string,
                rationale,
                ..
            } => {
                assert_eq!(id, 7);
                assert_eq!(old_string, "old");
                assert_eq!(new_string, "new");
                assert_eq!(rationale, "clarify wording");
            }
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn patch_requires_rationale() {
        let err = parse_args(
            ["patch", "7", "--replace", "old", "new"]
                .iter()
                .map(|s| s.to_string())
                .collect::<Vec<_>>(),
        );
        match err {
            Err(MemError::Usage(msg)) => assert!(msg.contains("--rationale")),
            other => panic!("expected usage error, got: {other:?}"),
        }
    }

    #[test]
    fn projects_parses_as_its_own_command() {
        assert!(matches!(
            parse(&["--url", "http://127.0.0.1:36631", "projects"]),
            Command::Projects
        ));
    }

    #[test]
    fn projects_rejects_a_trailing_argument() {
        let err = parse_args(
            ["--url", "http://127.0.0.1:36631", "projects", "extra"]
                .iter()
                .map(|s| s.to_string())
                .collect::<Vec<_>>(),
        );
        match err {
            Err(MemError::Usage(msg)) => assert!(msg.contains("mem projects")),
            other => panic!("expected usage error, got: {other:?}"),
        }
    }

    #[test]
    fn projects_rejects_a_project_selector() {
        // Scoping "which projects can I read" to one project is meaningless,
        // and silently ignoring the flag would read as a filtered answer.
        let err = parse_args(
            [
                "--url",
                "http://127.0.0.1:36631",
                "--project",
                "be",
                "projects",
            ]
            .iter()
            .map(|s| s.to_string())
            .collect::<Vec<_>>(),
        );
        match err {
            Err(MemError::Usage(msg)) => assert!(msg.contains("no --project selector")),
            other => panic!("expected usage error, got: {other:?}"),
        }
    }

    #[test]
    fn project_line_distinguishes_host_and_readable_links() {
        assert_eq!(
            project_line(&json!({ "slug": "hq", "host": true, "memory": "off" })),
            "hq (this project) — memory off"
        );
        assert_eq!(
            project_line(&json!({ "slug": "app", "host": true, "memory": "on" })),
            "app (this project) — memory on"
        );
        assert_eq!(
            project_line(&json!({ "slug": "be", "host": false, "memory": "on" })),
            "be — memory on; read with `mem --project be <query>` or `mem get be#42`"
        );
        // Listed, not dropped: this line is the answer to "why was be unavailable".
        assert_eq!(
            project_line(&json!({ "slug": "fe", "host": false, "memory": "off" })),
            "fe — memory off; not readable from here"
        );
    }

    #[test]
    fn mcp_endpoint_appends_mcp_to_bare_base() {
        assert_eq!(
            mcp_endpoint("http://127.0.0.1:36631"),
            "http://127.0.0.1:36631/mcp"
        );
    }

    #[test]
    fn mcp_endpoint_is_idempotent_for_existing_mcp_path() {
        assert_eq!(
            mcp_endpoint("https://unc.example.com/mcp"),
            "https://unc.example.com/mcp"
        );
    }

    #[test]
    fn mcp_endpoint_trims_trailing_slash_before_appending() {
        assert_eq!(
            mcp_endpoint("http://127.0.0.1:36631/"),
            "http://127.0.0.1:36631/mcp"
        );
        assert_eq!(
            mcp_endpoint("https://unc.example.com/mcp/"),
            "https://unc.example.com/mcp"
        );
    }

    #[test]
    fn env_url_is_resolved_to_mcp_endpoint() {
        // A bare `--url` base is normalized to the `/mcp` endpoint on the resolved config.
        let config = parse_args(
            ["--url", "http://127.0.0.1:36631", "kinds"]
                .iter()
                .map(|s| s.to_string())
                .collect::<Vec<_>>(),
        )
        .expect("parse");
        assert_eq!(config.url, "http://127.0.0.1:36631/mcp");
    }

    #[test]
    fn parse_id_accepts_bare_hash_and_memory_scheme() {
        assert_eq!(parse_id("42").unwrap(), 42);
        assert_eq!(parse_id("#42").unwrap(), 42);
        assert_eq!(parse_id("memory://42").unwrap(), 42);
        assert_eq!(parse_id("  memory://42  ").unwrap(), 42);
    }

    #[test]
    fn get_normalizes_mixed_id_forms() {
        match parse(&[
            "--url",
            "http://127.0.0.1:1234",
            "get",
            "memory://7",
            "#8",
            "9",
        ]) {
            Command::Get { refs, .. } => assert_eq!(
                refs,
                vec![
                    MemoryRef {
                        project: None,
                        id: 7
                    },
                    MemoryRef {
                        project: None,
                        id: 8
                    },
                    MemoryRef {
                        project: None,
                        id: 9
                    },
                ]
            ),
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn get_accepts_project_selector_and_namespaced_ref() {
        let cfg = parse_args(vec![
            "--url".into(),
            "http://127.0.0.1:1234".into(),
            "--project".into(),
            "be".into(),
            "get".into(),
            "be#42".into(),
        ])
        .unwrap();
        assert_eq!(cfg.project.as_deref(), Some("be"));
        assert!(matches!(
            cfg.command,
            Command::Get { refs, .. }
                if refs == vec![MemoryRef { project: Some("be".into()), id: 42 }]
        ));
    }

    #[test]
    fn rejects_mixed_or_mutating_project_selectors() {
        let base = vec!["--url".to_string(), "http://127.0.0.1:1234".to_string()];
        let mut mixed = base.clone();
        mixed.extend(["get".into(), "be#1".into(), "fe#2".into()]);
        assert!(parse_args(mixed)
            .unwrap_err()
            .to_string()
            .contains("mix project"));

        let mut mixed_host = base.clone();
        mixed_host.extend(["get".into(), "be#1".into(), "2".into()]);
        assert!(parse_args(mixed_host)
            .unwrap_err()
            .to_string()
            .contains("namespaced and host"));

        let mut mutation = base;
        mutation.extend(["--project".into(), "be".into(), "rm".into(), "1".into()]);
        assert!(parse_args(mutation)
            .unwrap_err()
            .to_string()
            .contains("read-only"));
    }

    #[test]
    fn parse_id_rejects_non_numeric() {
        assert!(parse_id("memory://abc").is_err());
        assert!(parse_id("#0").is_err());
    }

    #[test]
    fn normalize_piped_body_treats_empty_as_none() {
        assert_eq!(normalize_piped_body(String::new()), None);
        assert_eq!(normalize_piped_body("   \n\t ".to_string()), None);
        assert_eq!(
            normalize_piped_body("body".to_string()),
            Some("body".to_string())
        );
    }

    #[test]
    fn patch_unknown_flag_lists_valid_flags() {
        let err = parse_args(
            ["patch", "7", "--append", "more"]
                .iter()
                .map(|s| s.to_string())
                .collect::<Vec<_>>(),
        );
        match err {
            Err(MemError::Usage(msg)) => {
                assert!(msg.contains("--replace"));
                assert!(msg.contains("mem update"));
            }
            other => panic!("expected usage error, got: {other:?}"),
        }
    }

    #[test]
    fn update_requires_rationale() {
        let err = parse_args(
            ["update", "7", "--desc", "new desc", "--content", "body"]
                .iter()
                .map(|s| s.to_string())
                .collect::<Vec<_>>(),
        );
        match err {
            Err(MemError::Usage(msg)) => assert!(msg.contains("--rationale")),
            other => panic!("expected usage error, got: {other:?}"),
        }
    }

    #[test]
    fn version_tokens_reconcile_shared_stage_transitions_without_aliasing() {
        let d = tmpdir();
        sync_body_file(d.path(), "42.md", "body", Some("7"), false).unwrap();
        reconcile_scratch_in(d.path(), 42, true, Some("sAb123.1"));
        assert_eq!(
            read_version_sidecar(d.path(), "42.md").as_deref(),
            Some("sAb123.1")
        );
        std::fs::write(d.path().join("42.md"), "local edit").unwrap();
        let outcome = sync_body_file(
            d.path(),
            "42.md",
            "new server text",
            Some("sAb123.2"),
            false,
        )
        .unwrap();
        assert_eq!(outcome, SyncOutcome::KeptLocalEditsVersionMoved);
        assert_eq!(
            read_version_sidecar(d.path(), "42.md").as_deref(),
            Some("sAb123.1")
        );
        reconcile_scratch_in(d.path(), 42, true, Some("11"));
        assert_eq!(
            read_version_sidecar(d.path(), "42.md").as_deref(),
            Some("11")
        );
        assert_eq!(
            read_body_file(&d.path().join("42.md")).unwrap(),
            "local edit"
        );
    }

    #[test]
    fn successful_writes_without_valid_tokens_invalidate_scratch_and_sidecar() {
        for version in [None, Some("invalid"), Some("")] {
            let d = tmpdir();
            sync_body_file(d.path(), "42.md", "body", Some("sAb.1"), false).unwrap();
            reconcile_scratch_in(d.path(), 42, true, version);
            assert!(!d.path().join("42.md").exists());
            assert!(!d.path().join(".42.md.version").exists());
        }
        let d = tmpdir();
        sync_body_file(d.path(), "42.md", "body", Some("sAb.1"), false).unwrap();
        sync_body_file(d.path(), "42.md", "body", None, false).unwrap();
        assert_eq!(read_version_sidecar(d.path(), "42.md"), None);
    }

    #[test]
    fn write_response_version_headers_are_hidden_and_json_is_preserved() {
        for (text, token) in [
            ("version: sAb123.4\n\n{\"id\":42}", Some("sAb123.4")),
            ("version: 9\r\n\r\n{\"id\":42}", Some("9")),
            ("version: invalid\n{\"id\":42}", None),
            ("{\"id\":42}", None),
        ] {
            let result = parse_tool_response(text).unwrap();
            assert_eq!(result.data, json!({"id":42}));
            assert_eq!(result.version.as_deref(), token);
        }
        let (header, token) = take_version_line("id: 42\nversion: sAb123.4\nchars: 5/4096");
        assert_eq!(token.as_deref(), Some("sAb123.4"));
        assert!(!header.contains("version:"));
        assert!(parse_tool_response("version: sAb.1").is_err());
        assert!(parse_tool_response("version: sAb.1\nnot json").is_err());
        let response = parse_tool_response("{\"content\":\"version: sAb.1\"}").unwrap();
        assert_eq!(response.version, None);
        assert_eq!(response.data["content"], "version: sAb.1");
    }

    #[test]
    fn conflict_markers_reject_reserved_labels_but_allow_markdown_setext() {
        for body in [
            "<<<<<<< current\nleft\n=======\nright\n>>>>>>> proposed",
            "<<<<<<< current\r\nleft\r\n=======\r\nright\r\n>>>>>>> proposed\r\n",
            "before\n<<<<<<< current\nafter",
            "before\n>>>>>>> proposed\nafter",
        ] {
            assert!(reject_conflict_markers(body).is_err(), "{body}");
        }
        for body in [
            "Heading\n=======\ntext",
            "ordinary prose",
            "inline <<<<<<< current",
            " <<<<<<< current",
            "<<<<<<< custom",
            ">>>>>>> custom",
            "<<<<<<< currently",
        ] {
            reject_conflict_markers(body).unwrap();
        }
    }

    #[tokio::test]
    async fn conflict_markers_on_save_update_never_reach_http() {
        let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen = calls.clone();
        let app = axum::Router::new().fallback(move || {
            let seen = seen.clone();
            async move {
                seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                "unexpected HTTP"
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/mcp", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        for content in ["<<<<<<< current\nbody", "body\n>>>>>>> proposed\r\n"] {
            for content_source in [
                ContentSource::Inline,
                ContentSource::File,
                ContentSource::Stdin,
            ] {
                for command in [
                    Command::Save {
                        kind: "arch".into(),
                        description: "test".into(),
                        content: content.into(),
                        content_source,
                    },
                    Command::Update {
                        id: 42,
                        description: None,
                        content: Some(content.into()),
                        content_source: Some(content_source),
                        from_scratch_file: true,
                        rationale: "resolve".into(),
                    },
                ] {
                    let err = run_config(Config {
                        url: url.clone(),
                        project: None,
                        command,
                    })
                    .await
                    .unwrap_err();
                    assert!(err.to_string().contains("unresolved memory conflict"));
                }
            }
        }
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 0);
        server.abort();
    }

    #[tokio::test]
    async fn tool_call_returns_authoritative_stage_token_separately_from_data() {
        let app = axum::Router::new().fallback(|| async {
            axum::Json(json!({"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"version: sAb123.2\n\n{\"id\":42}"}]}}))
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/mcp", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let result = call_tool(&url, "update_memory", json!({"id":42,"content":"resolved"}))
            .await
            .unwrap();
        assert_eq!(result.version.as_deref(), Some("sAb123.2"));
        assert_eq!(result.data, json!({"id":42}));
        let d = tmpdir();
        sync_body_file(d.path(), "42.md", "resolved", Some("7"), false).unwrap();
        reconcile_scratch_in(d.path(), 42, true, result.version.as_deref());
        assert_eq!(
            read_version_sidecar(d.path(), "42.md").as_deref(),
            Some("sAb123.2")
        );
        server.abort();
    }

    #[tokio::test]
    async fn rm_quotes_stage_token_and_only_cleans_scratch_after_success() {
        let calls = std::sync::Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let seen = calls.clone();
        let app = axum::Router::new().fallback(move |axum::Json(request): axum::Json<Value>| {
            let seen = seen.clone();
            async move {
                let attempt = {
                    let mut calls = seen.lock().unwrap();
                    calls.push(request);
                    calls.len()
                };
                if attempt == 1 {
                    axum::Json(json!({"jsonrpc":"2.0","id":1,"result":{"isError":true,"content":[{"type":"text","text":"version conflict"}]}}))
                } else {
                    axum::Json(json!({"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{\"ok\":true}"}]}}))
                }
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/mcp", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let d = tmpdir();
        sync_body_file(d.path(), "42.md", "body", Some("sAb123.7"), false).unwrap();
        assert!(remove_memory(&url, 42, Some(d.path())).await.is_err());
        assert_eq!(
            read_version_sidecar(d.path(), "42.md").as_deref(),
            Some("sAb123.7")
        );
        assert_eq!(read_body_file(&d.path().join("42.md")).unwrap(), "body");
        remove_memory(&url, 42, Some(d.path())).await.unwrap();
        assert!(!d.path().join("42.md").exists());
        assert!(!d.path().join(".42.md.version").exists());
        for request in calls.lock().unwrap().iter() {
            assert_eq!(request["params"]["name"], "delete_memory");
            assert_eq!(
                request["params"]["arguments"],
                json!({"id":42,"version":"sAb123.7"})
            );
        }
        server.abort();
    }
}
