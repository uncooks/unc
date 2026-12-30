use sha2::{Digest, Sha256};
use std::io::Write as _;
use std::os::unix::fs::OpenOptionsExt as _;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};
use unc_runtime::document_client::{
    parse_document_ref, parse_mutation_result, read_mutation_file, validate_document_read_ref,
    validate_document_source_ref, DocumentClient, DocumentClientError, DocumentRefKind,
    MutationBusinessResponse,
};
use unc_runtime::document_mutation::{
    NormalizedDocumentMutationRequest, PendingDocumentMutation, PendingMutationLock,
};

#[derive(Debug, thiserror::Error)]
enum DocError {
    #[error("{0}")]
    Usage(String),
    #[error(transparent)]
    Client(#[from] DocumentClientError),
    #[error(transparent)]
    Mutation(#[from] unc_runtime::document_mutation::PendingMutationError),
    #[error("{0}\nOutcome unknown. The write may have been applied. Repeating the write from the same agent directory resumes the saved request.")]
    UnknownMutation(DocumentClientError),
    #[error("write succeeded: {reference}; could not read it back: {source}")]
    ReadAfterWrite {
        reference: String,
        source: Box<DocError>,
    },
    #[error("")]
    Reported,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Config {
    url: Option<String>,
    command: Command,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Command {
    List {
        query: Option<String>,
        scope: Option<Scope>,
        kind: Option<String>,
    },
    Kinds,
    Get {
        reference: String,
        overwrite: bool,
    },
    Create {
        title: String,
        kind: Option<String>,
        file: PathBuf,
        rationale: String,
    },
    Update {
        reference: String,
        title: Option<String>,
        kind: Option<String>,
        file: Option<UpdateFile>,
        rationale: String,
    },
    Diff {
        reference: String,
        against: Option<String>,
        overwrite: bool,
    },
    Help,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum UpdateFile {
    Scratch,
    Explicit(PathBuf),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Scope {
    Task,
    Project,
}

impl Scope {
    fn as_str(self) -> &'static str {
        match self {
            Self::Task => "task",
            Self::Project => "project",
        }
    }
}

#[tokio::main]
async fn main() {
    if let Err(error) = run().await {
        if !matches!(error, DocError::Reported) {
            eprintln!("doc: {error}");
        }
        std::process::exit(1);
    }
}

async fn run_mutation(
    client: &DocumentClient,
    lock: PendingMutationLock,
    pending: PendingDocumentMutation,
    resumed: bool,
) -> Result<(), DocError> {
    match client
        .mutate(pending.invocation_id, &pending.request)
        .await
        .map_err(|error| {
            if error.mutation_outcome_unknown() {
                DocError::UnknownMutation(error)
            } else {
                error.into()
            }
        })? {
        MutationBusinessResponse::Rejected(message) => {
            let mut stderr = std::io::stderr().lock();
            writeln!(stderr, "doc: {message}").map_err(DocumentClientError::File)?;
            if resumed {
                writeln!(stderr, "The earlier attempt may have been applied. Check with `doc get` or `doc list`.")
                    .map_err(DocumentClientError::File)?;
            }
            stderr.flush().map_err(DocumentClientError::File)?;
            lock.complete(&pending)?;
            Err(DocError::Reported)
        }
        MutationBusinessResponse::Success(value) => {
            let result = parse_mutation_result(value).map_err(DocError::UnknownMutation)?;
            let path = async {
                let guard = LocalEditGuard::protect(&agent_dir()?, &result.result_ref, false)?;
                let read = client.read(&result.result_ref).await?;
                if read.exact_ref != result.result_ref {
                    return Err(DocumentClientError::InvalidResponse(
                        "document mutation read returned a different exact ref".to_string(),
                    )
                    .into());
                }
                record_read_file(&read.path, &read.exact_ref, &guard)?;
                guard.restore()?;
                Ok::<_, DocError>(read.path)
            }
            .await
            .map_err(|source| DocError::ReadAfterWrite {
                reference: result.result_ref.clone(),
                source: Box::new(source),
            })?;
            let label = match result.kind {
                DocumentRefKind::Revision { .. } => "revision",
                DocumentRefKind::Proposal { .. } => "proposal",
                DocumentRefKind::Document => unreachable!("validated mutation result"),
            };
            let mut stdout = std::io::stdout().lock();
            writeln!(stdout, "{label}: {}", result.result_ref)
                .map_err(DocumentClientError::File)?;
            writeln!(stdout, "file: {}", path.display()).map_err(DocumentClientError::File)?;
            if pending.request.tool == "update_document" {
                let fields: Vec<_> = ["title", "kind", "body"]
                    .into_iter()
                    .filter(|field| pending.request.arguments.get(*field).is_some())
                    .collect();
                writeln!(stdout, "updated: {}", fields.join(", "))
                    .map_err(DocumentClientError::File)?;
            }
            stdout.flush().map_err(DocumentClientError::File)?;
            lock.complete(&pending)?;
            Ok(())
        }
    }
}

async fn run() -> Result<(), DocError> {
    let config = parse_args(std::env::args().skip(1).collect())?;
    if config.command == Command::Help {
        print_help();
        return Ok(());
    }
    let client = DocumentClient::from_url(config.url)?;
    match config.command {
        Command::List { query, scope, kind } => {
            let result = client
                .list(query.as_deref(), scope.map(Scope::as_str), kind.as_deref())
                .await?;
            for document in result.documents {
                println!(
                    "{}\t{}\t{}",
                    document.id,
                    document.kind,
                    one_line(&document.title)
                );
            }
        }
        Command::Kinds => {
            let result = client.kinds().await?;
            for kind in result.kinds {
                println!("{}\t{}", kind.name, one_line(&kind.description));
            }
        }
        Command::Get {
            reference,
            overwrite,
        } => {
            let agent_dir = agent_dir()?;
            let guard = LocalEditGuard::protect(&agent_dir, &reference, overwrite)?;
            let read = client.read(&reference).await?;
            record_read_file(&read.path, &read.exact_ref, &guard)?;
            guard.restore()?;
            println!("ref: {}", read.exact_ref);
            println!("title: {}", one_line(&read.title));
            println!("kind: {}", read.kind.as_deref().unwrap_or(""));
            println!("file: {}", read.path.display());
        }
        Command::Create {
            title,
            kind,
            file,
            rationale,
        } => {
            let scratch = document_dir_for_project(&project_slug()?)?;
            let lock = PendingMutationLock::acquire(&scratch)?;
            let (pending, resumed) = if let Some(saved) = lock.load()? {
                (saved, true)
            } else {
                let body = read_mutation_file(&file)?;
                let mut arguments = Map::new();
                arguments.insert("title".into(), Value::String(title));
                if let Some(kind) = kind {
                    arguments.insert("kind".into(), Value::String(kind));
                }
                arguments.insert("body".into(), Value::String(body));
                arguments.insert("rationale".into(), Value::String(rationale));
                let prepared = lock.prepare(NormalizedDocumentMutationRequest::new(
                    "/mcp",
                    "create_document",
                    Value::Object(arguments),
                ))?;
                (prepared.envelope, prepared.replaying)
            };
            run_mutation(&client, lock, pending, resumed).await?;
        }
        Command::Update {
            reference,
            title,
            kind,
            file,
            rationale,
        } => {
            let scratch = document_path(&reference)?
                .parent()
                .expect("document file has a parent")
                .to_path_buf();
            std::fs::create_dir_all(&scratch).map_err(DocumentClientError::File)?;
            let lock = PendingMutationLock::acquire(&scratch)?;
            let (pending, resumed) = if let Some(saved) = lock.load()? {
                (saved, true)
            } else {
                let mut arguments = Map::new();
                arguments.insert("ref".into(), Value::String(reference.clone()));
                if let Some(title) = title {
                    arguments.insert("title".into(), Value::String(title));
                }
                if let Some(kind) = kind {
                    arguments.insert("kind".into(), Value::String(kind));
                }
                if let Some(file) = file {
                    let path = match file {
                        UpdateFile::Scratch => resolve_update_file(&reference)?,
                        UpdateFile::Explicit(path) => path,
                    };
                    arguments.insert("body".into(), Value::String(read_mutation_file(&path)?));
                }
                arguments.insert("rationale".into(), Value::String(rationale));
                let prepared = lock.prepare(NormalizedDocumentMutationRequest::new(
                    "/mcp",
                    "update_document",
                    Value::Object(arguments),
                ))?;
                (prepared.envelope, prepared.replaying)
            };
            run_mutation(&client, lock, pending, resumed).await?;
        }
        Command::Diff {
            reference,
            against,
            overwrite,
        } => {
            let agent_dir = agent_dir()?;
            let guard = LocalEditGuard::protect(&agent_dir, &reference, overwrite)?;
            let diff = client.diff(&reference, against.as_deref()).await?;
            let parsed = parse_document_ref(&diff.to_ref)?;
            let diff_dir = agent_dir
                .join(parsed.project)
                .join("doc")
                .join(parsed.sequence.to_string())
                .join("diff");
            if diff.path.parent() != Some(diff_dir.as_path())
                || diff.path.extension().and_then(|s| s.to_str()) != Some("diff")
            {
                return Err(DocError::Usage(format!(
                    "runtime returned unexpected diff path: {}",
                    diff.path.display()
                )));
            }
            record_file(&diff.path, &diff.to_ref, &guard)?;
            guard.restore()?;
            println!("from: {}", diff.from_ref.as_deref().unwrap_or(""));
            println!("to: {}", diff.to_ref);
            println!("file: {}", diff.path.display());
        }
        Command::Help => unreachable!(),
    }
    Ok(())
}

fn parse_args(args: Vec<String>) -> Result<Config, DocError> {
    let (args, url) = take_global_url(args)?;
    let command = match args.first().map(String::as_str) {
        None | Some("--help" | "-h" | "help") => Command::Help,
        Some("list") => parse_list(&args[1..])?,
        Some("kinds") => {
            if args.len() != 1 {
                return Err(DocError::Usage("usage: doc kinds".to_string()));
            }
            Command::Kinds
        }
        Some("get") => parse_get(&args[1..])?,
        Some("create") => parse_create(&args[1..])?,
        Some("update") => parse_update(&args[1..])?,
        Some("diff") => parse_diff(&args[1..])?,
        Some(command) => {
            return Err(DocError::Usage(format!(
                "unknown command {command:?}; expected list, kinds, get, create, update, or diff"
            )))
        }
    };
    Ok(Config { url, command })
}

fn take_global_url(args: Vec<String>) -> Result<(Vec<String>, Option<String>), DocError> {
    let mut kept = Vec::new();
    let mut url = None;
    let mut index = 0;
    while index < args.len() {
        if args[index] == "--url" {
            index += 1;
            let value = args
                .get(index)
                .ok_or_else(|| DocError::Usage("--url requires a value".to_string()))?;
            if url.replace(value.clone()).is_some() {
                return Err(DocError::Usage("--url may be passed only once".to_string()));
            }
        } else {
            kept.push(args[index].clone());
        }
        index += 1;
    }
    Ok((kept, url))
}

fn parse_list(args: &[String]) -> Result<Command, DocError> {
    let mut query = Vec::new();
    let mut scope = None;
    let mut kind = None;
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--scope" => {
                index += 1;
                let value = required_value(args, index, "--scope")?;
                let parsed = match value {
                    "task" => Scope::Task,
                    "project" => Scope::Project,
                    _ => {
                        return Err(DocError::Usage(
                            "--scope must be task or project".to_string(),
                        ))
                    }
                };
                if scope.replace(parsed).is_some() {
                    return Err(DocError::Usage(
                        "--scope may be passed only once".to_string(),
                    ));
                }
            }
            "--kind" => {
                index += 1;
                let value = required_value(args, index, "--kind")?;
                if kind.replace(value.to_string()).is_some() {
                    return Err(DocError::Usage(
                        "--kind may be passed only once".to_string(),
                    ));
                }
            }
            value if value.starts_with('-') => {
                return Err(DocError::Usage(format!("unknown list argument: {value}")))
            }
            value => query.push(value.to_string()),
        }
        index += 1;
    }
    Ok(Command::List {
        query: (!query.is_empty()).then(|| query.join(" ")),
        scope,
        kind,
    })
}

fn parse_get(args: &[String]) -> Result<Command, DocError> {
    let mut reference = None;
    let mut overwrite = false;
    for argument in args {
        match argument.as_str() {
            "--overwrite" if !overwrite => overwrite = true,
            "--overwrite" => {
                return Err(DocError::Usage(
                    "--overwrite may be passed only once".to_string(),
                ))
            }
            value if value.starts_with('-') => {
                return Err(DocError::Usage(format!("unknown get argument: {value}")))
            }
            value if reference.is_none() => reference = Some(value.to_string()),
            _ => {
                return Err(DocError::Usage(
                    "usage: doc get REF [--overwrite]".to_string(),
                ))
            }
        }
    }
    let reference =
        reference.ok_or_else(|| DocError::Usage("usage: doc get REF [--overwrite]".to_string()))?;
    validate_document_read_ref(&reference)?;
    Ok(Command::Get {
        reference,
        overwrite,
    })
}

fn parse_create(args: &[String]) -> Result<Command, DocError> {
    let mut title = None;
    let mut kind = None;
    let mut file = None;
    let mut rationale = None;
    let mut index = 0;
    while index < args.len() {
        let flag = args[index].as_str();
        index += 1;
        let value = required_value(args, index, flag)?;
        match flag {
            "--title" => set_once(&mut title, value.to_string(), "--title")?,
            "--kind" => set_once(&mut kind, value.to_string(), "--kind")?,
            "--file" => set_once(&mut file, PathBuf::from(value), "--file")?,
            "--rationale" => set_once(&mut rationale, value.to_string(), "--rationale")?,
            value => return Err(DocError::Usage(format!("unknown create argument: {value}"))),
        }
        index += 1;
    }
    Ok(Command::Create {
        title: title.ok_or_else(|| DocError::Usage("--title is required".to_string()))?,
        kind,
        file: file.ok_or_else(|| DocError::Usage("--file is required".to_string()))?,
        rationale: rationale
            .ok_or_else(|| DocError::Usage("--rationale is required".to_string()))?,
    })
}

fn parse_update(args: &[String]) -> Result<Command, DocError> {
    let mut reference = None;
    let mut title = None;
    let mut kind = None;
    let mut file = None;
    let mut rationale = None;
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--title" | "--kind" | "--rationale" => {
                let flag = args[index].as_str();
                index += 1;
                let value = required_value(args, index, flag)?;
                match flag {
                    "--title" => set_once(&mut title, value.to_string(), flag)?,
                    "--kind" => set_once(&mut kind, value.to_string(), flag)?,
                    "--rationale" => set_once(&mut rationale, value.to_string(), flag)?,
                    _ => unreachable!(),
                }
            }
            "--file" => {
                if file.is_some() {
                    return Err(DocError::Usage(
                        "--file may be passed only once".to_string(),
                    ));
                }
                file = Some(match args.get(index + 1) {
                    Some(value) if !value.starts_with("--") => {
                        index += 1;
                        UpdateFile::Explicit(PathBuf::from(value))
                    }
                    _ => UpdateFile::Scratch,
                });
            }
            value if value.starts_with('-') => {
                return Err(DocError::Usage(format!("unknown update argument: {value}")))
            }
            value if reference.is_none() => reference = Some(value.to_string()),
            _ => {
                return Err(DocError::Usage(
                    "usage: doc update REF [--title TITLE] [--kind KIND] [--file [PATH]] --rationale WHY"
                        .to_string(),
                ))
            }
        }
        index += 1;
    }
    let reference = reference.ok_or_else(|| {
        DocError::Usage(
            "usage: doc update REF [--title TITLE] [--kind KIND] [--file [PATH]] --rationale WHY"
                .to_string(),
        )
    })?;
    validate_document_source_ref(&reference)?;
    if title.is_none() && kind.is_none() && file.is_none() {
        return Err(DocError::Usage(
            "no updates specified: pass --title, --kind, or --file; local edits require --file (working file) or --file PATH"
                .to_string(),
        ));
    }
    Ok(Command::Update {
        reference,
        title,
        kind,
        file,
        rationale: rationale
            .ok_or_else(|| DocError::Usage("--rationale is required".to_string()))?,
    })
}

fn parse_diff(args: &[String]) -> Result<Command, DocError> {
    let mut operands = Vec::new();
    let mut overwrite = false;
    for argument in args {
        match argument.as_str() {
            "--overwrite" if !overwrite => overwrite = true,
            "--overwrite" => {
                return Err(DocError::Usage(
                    "--overwrite may be passed only once".to_string(),
                ))
            }
            value if value.starts_with('-') => {
                return Err(DocError::Usage(format!("unknown diff argument: {value}")))
            }
            value if operands.len() < 2 => operands.push(value.to_string()),
            _ => {
                return Err(DocError::Usage(
                    "usage: doc diff REF [AGAINST] [--overwrite]".to_string(),
                ))
            }
        }
    }
    let reference = operands.first().cloned().ok_or_else(|| {
        DocError::Usage("usage: doc diff REF [AGAINST] [--overwrite]".to_string())
    })?;
    validate_document_source_ref(&reference)?;
    let against = operands.get(1).cloned();
    if let Some(against) = &against {
        validate_document_source_ref(against)?;
        let reference_parts = parse_document_ref(&reference)?;
        let against_parts = parse_document_ref(against)?;
        if reference_parts.project != against_parts.project
            || reference_parts.sequence != against_parts.sequence
        {
            return Err(DocError::Usage(
                "document diff operands identify different documents".to_string(),
            ));
        }
    }
    Ok(Command::Diff {
        reference,
        against,
        overwrite,
    })
}

fn set_once<T>(slot: &mut Option<T>, value: T, flag: &str) -> Result<(), DocError> {
    if slot.replace(value).is_some() {
        return Err(DocError::Usage(format!("{flag} may be passed only once")));
    }
    Ok(())
}

fn required_value<'a>(args: &'a [String], index: usize, flag: &str) -> Result<&'a str, DocError> {
    args.get(index)
        .map(String::as_str)
        .filter(|value| !value.starts_with("--"))
        .ok_or_else(|| DocError::Usage(format!("{flag} requires a value")))
}

fn agent_dir() -> Result<PathBuf, DocError> {
    let path = std::env::var("UNC_AGENT_DIR")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| DocError::Usage("UNC_AGENT_DIR is unset".to_string()))?;
    if !path.is_absolute() {
        return Err(DocError::Usage(
            "UNC_AGENT_DIR must be absolute".to_string(),
        ));
    }
    Ok(path)
}

fn project_slug() -> Result<String, DocError> {
    let slug = std::env::var("UNC_PROJECT_SLUG")
        .ok()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| DocError::Usage("UNC_PROJECT_SLUG is unset".to_string()))?;
    unc_runtime::agent_paths::validate_project_slug(&slug)
        .map_err(|_| DocError::Usage("UNC_PROJECT_SLUG is invalid".to_string()))?;
    Ok(slug)
}

fn document_dir_for_project(project: &str) -> Result<PathBuf, DocError> {
    unc_runtime::agent_paths::validate_project_slug(project)
        .map_err(|_| DocError::Usage("document project slug is invalid".to_string()))?;
    let dir = agent_dir()?.join(project).join("doc");
    std::fs::create_dir_all(&dir).map_err(DocumentClientError::File)?;
    Ok(dir)
}

fn document_path(reference: &str) -> Result<PathBuf, DocError> {
    let parsed = parse_document_ref(reference)?;
    let dir = document_dir_for_project(&parsed.project)?;
    let path = match parsed.kind {
        DocumentRefKind::Revision { revision } => {
            dir.join(format!("{}-{revision}.md", parsed.sequence))
        }
        DocumentRefKind::Proposal { proposal, .. } => dir
            .join(parsed.sequence.to_string())
            .join("proposal")
            .join(format!("{proposal}.md")),
        DocumentRefKind::Document => {
            return Err(DocError::Usage(
                "an exact document ref is required".to_string(),
            ))
        }
    };
    Ok(path)
}

fn file_sidecar(path: &Path) -> PathBuf {
    path.with_file_name(format!(
        ".{}.ref",
        path.file_name().unwrap().to_string_lossy()
    ))
}

fn file_hash(bytes: &[u8]) -> String {
    unc_runtime::wire::lowercase_hex(&Sha256::digest(bytes))
}

fn record_file(path: &Path, reference: &str, guard: &LocalEditGuard) -> Result<(), DocError> {
    if guard.protected(path) {
        return Ok(());
    }
    let bytes = std::fs::read(path).map_err(DocumentClientError::File)?;
    let sidecar = file_sidecar(path);
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&sidecar)
        .map_err(DocumentClientError::File)?;
    file.write_all(format!("{reference}\n{}", file_hash(&bytes)).as_bytes())
        .map_err(DocumentClientError::File)?;
    Ok(())
}

fn record_read_file(path: &Path, reference: &str, guard: &LocalEditGuard) -> Result<(), DocError> {
    let expected = document_path(reference)?;
    if path != expected {
        return Err(DocError::Usage(format!(
            "runtime returned unexpected document path: {}",
            path.display()
        )));
    }
    record_file(path, reference, guard)
}

fn resolve_update_file(reference: &str) -> Result<PathBuf, DocError> {
    let path = document_path(reference)?;
    let recorded =
        std::fs::read_to_string(file_sidecar(&path)).map_err(DocumentClientError::File)?;
    let (held_ref, _) = recorded
        .split_once('\n')
        .ok_or_else(|| DocError::Usage("document sidecar is invalid".to_string()))?;
    if held_ref != reference {
        return Err(DocError::Usage(
            "document sidecar ref differs from update ref".to_string(),
        ));
    }
    Ok(path)
}

/// Park edited files before `read` overwrites its files, then put them back even
/// when the request fails. The sidecar records the ref and fetched content hash.
/// One parked file: original path, backup path, and the optional
/// `(sidecar, parked sidecar)` pair moved with it.
type ParkedFile = (PathBuf, PathBuf, Option<(PathBuf, PathBuf)>);

struct LocalEditGuard {
    parked: Vec<ParkedFile>,
}

impl LocalEditGuard {
    fn protect(agent_dir: &Path, reference: &str, overwrite: bool) -> Result<Self, DocError> {
        let parsed = parse_document_ref(reference)?;
        let dir = agent_dir.join(&parsed.project).join("doc");
        let mut guard = Self { parked: Vec::new() };
        if overwrite || !dir.exists() {
            return Ok(guard);
        }
        let mut candidates = Vec::new();
        let top = format!("{}-", parsed.sequence);
        for entry in std::fs::read_dir(&dir).map_err(DocumentClientError::File)? {
            let entry = entry.map_err(DocumentClientError::File)?;
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with(&top) && path.is_file() {
                candidates.push(path);
            }
        }
        let nested = dir.join(parsed.sequence.to_string());
        if nested.exists() {
            collect_files(&nested, &mut candidates)?;
        }
        for path in candidates {
            if !matches!(
                path.extension().and_then(|s| s.to_str()),
                Some("md" | "diff")
            ) {
                continue;
            }
            let sidecar = file_sidecar(&path);
            let current = std::fs::read(&path).map_err(DocumentClientError::File)?;
            let held = std::fs::read_to_string(&sidecar).ok();
            let clean = held
                .as_deref()
                .and_then(|s| s.split_once('\n'))
                .map(|(_, hash)| hash == file_hash(&current))
                .unwrap_or(false);
            if clean {
                continue;
            }
            let backup = path.with_file_name(format!(
                ".{}.local-{}",
                path.file_name().unwrap().to_string_lossy(),
                uuid::Uuid::new_v4()
            ));
            std::fs::rename(&path, &backup).map_err(DocumentClientError::File)?;
            guard.parked.push((path, backup.clone(), None));
            let sidecars = if sidecar.exists() {
                let backup_sidecar = backup.with_extension("ref");
                std::fs::rename(&sidecar, &backup_sidecar).map_err(DocumentClientError::File)?;
                Some((sidecar, backup_sidecar))
            } else {
                None
            };
            guard.parked.last_mut().unwrap().2 = sidecars;
        }
        Ok(guard)
    }
    fn protected(&self, path: &Path) -> bool {
        self.parked.iter().any(|(original, _, _)| original == path)
    }
    fn restore(mut self) -> Result<(), DocError> {
        while let Some((original, backup, sidecars)) = self.parked.pop() {
            if let Err(error) = std::fs::rename(&backup, &original) {
                self.parked.push((original, backup, sidecars));
                return Err(DocumentClientError::File(error).into());
            }
            if let Some((sidecar, parked)) = sidecars {
                if let Err(error) = std::fs::rename(&parked, &sidecar) {
                    self.parked
                        .push((original, backup, Some((sidecar, parked))));
                    return Err(DocumentClientError::File(error).into());
                }
            }
            eprintln!(
                "doc: kept local edits in {}; pass --overwrite to discard them",
                original.display()
            );
        }
        Ok(())
    }
}

impl Drop for LocalEditGuard {
    fn drop(&mut self) {
        for (original, backup, sidecars) in self.parked.drain(..) {
            let _ = std::fs::rename(backup, original);
            if let Some((sidecar, parked)) = sidecars {
                let _ = std::fs::rename(parked, sidecar);
            }
        }
    }
}

fn collect_files(dir: &Path, out: &mut Vec<PathBuf>) -> Result<(), DocError> {
    for entry in std::fs::read_dir(dir).map_err(DocumentClientError::File)? {
        let entry = entry.map_err(DocumentClientError::File)?;
        let path = entry.path();
        if path.is_dir() {
            collect_files(&path, out)?;
        } else {
            out.push(path);
        }
    }
    Ok(())
}

fn one_line(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn print_help() {
    println!(
        r#"Usage:
  doc list [QUERY...] [--scope task|project] [--kind KIND]
  doc kinds
  doc get REF [--overwrite]
  doc create --title TITLE [--kind KIND] --file PATH --rationale WHY
  doc update REF [--title TITLE] [--kind KIND] [--file [PATH]] --rationale WHY
  doc diff REF [AGAINST] [--overwrite]

`doc get` writes a local working file and prints its metadata and path. It never prints the document body.

`doc update` requires at least one of `--title`, `--kind`, or `--file`. Only explicit fields are submitted; local edits are not submitted without `--file`.
`doc update REF --file` reads the working file created by `doc get REF`. Pass `--file PATH` to use another file. Successful updates print the submitted fields as `updated:` (not a content diff).

`doc get` and `doc diff` do not overwrite a locally changed scratch file unless you pass `--overwrite`."#
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strings(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    /// `.ref` sidecars persist this hash and later compare against it, so its
    /// encoding must stay byte-identical. Expected value is `sha256sum` of `hello\n`.
    #[test]
    fn file_hash_is_the_lowercase_sha256_hex() {
        assert_eq!(
            file_hash(b"hello\n"),
            "5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03"
        );
    }

    #[test]
    fn list_joins_query_and_accepts_frozen_filters() {
        let parsed = parse_args(strings(&[
            "list", "incident", "response", "--scope", "project", "--kind", "runbook",
        ]))
        .unwrap();
        assert_eq!(
            parsed.command,
            Command::List {
                query: Some("incident response".to_string()),
                scope: Some(Scope::Project),
                kind: Some("runbook".to_string()),
            }
        );
    }

    #[test]
    fn kinds_takes_no_arguments() {
        assert_eq!(
            parse_args(strings(&["kinds"])).unwrap().command,
            Command::Kinds
        );
        assert!(parse_args(strings(&["kinds", "guide"])).is_err());
    }

    #[test]
    fn get_accepts_overwrite_on_either_side_of_the_ref() {
        for args in [
            strings(&["get", "unc://alpha/document/2", "--overwrite"]),
            strings(&["get", "--overwrite", "unc://alpha/document/2"]),
        ] {
            assert_eq!(
                parse_args(args).unwrap().command,
                Command::Get {
                    reference: "unc://alpha/document/2".to_string(),
                    overwrite: true,
                }
            );
        }
    }

    #[test]
    fn create_update_and_diff_match_the_public_syntax() {
        assert_eq!(
            parse_args(strings(&[
                "create",
                "--title",
                "Runbook",
                "--kind",
                "guide",
                "--file",
                "/tmp/body.md",
                "--rationale",
                "incident update",
            ]))
            .unwrap()
            .command,
            Command::Create {
                title: "Runbook".to_string(),
                kind: Some("guide".to_string()),
                file: PathBuf::from("/tmp/body.md"),
                rationale: "incident update".to_string(),
            }
        );
        assert_eq!(
            parse_args(strings(&[
                "update",
                "unc://alpha/document/2-3/proposal/4",
                "--file",
                "--rationale",
                "revise",
            ]))
            .unwrap()
            .command,
            Command::Update {
                reference: "unc://alpha/document/2-3/proposal/4".to_string(),
                title: None,
                kind: None,
                file: Some(UpdateFile::Scratch),
                rationale: "revise".to_string(),
            }
        );
        assert_eq!(
            parse_args(strings(&[
                "diff",
                "unc://alpha/document/2/proposal/4",
                "unc://alpha/document/2-3",
                "--overwrite",
            ]))
            .unwrap()
            .command,
            Command::Diff {
                reference: "unc://alpha/document/2/proposal/4".to_string(),
                against: Some("unc://alpha/document/2-3".to_string()),
                overwrite: true,
            }
        );
    }

    #[test]
    fn update_and_diff_reject_noncanonical_or_bare_refs() {
        assert!(parse_args(strings(&[
            "update",
            "unc://alpha/document/2",
            "--rationale",
            "revise"
        ]))
        .is_err());
        assert!(parse_args(strings(&["diff", "unc://alpha/document/02-1/proposal/3"])).is_err());
        assert!(parse_args(strings(&[
            "diff",
            "unc://alpha/document/2-1",
            "unc://alpha/document/3-1"
        ]))
        .is_err());
    }

    #[test]
    fn update_requires_explicit_fields_and_preserves_metadata_only_updates() {
        let error = parse_args(strings(&[
            "update",
            "unc://alpha/document/2-3",
            "--rationale",
            "revise",
        ]))
        .unwrap_err()
        .to_string();
        assert!(error.contains("no updates specified"));
        assert!(error.contains("local edits require --file"));

        for flag in ["--title", "--kind"] {
            let command = parse_args(strings(&[
                "update",
                "unc://alpha/document/2-3",
                flag,
                "guide",
                "--rationale",
                "revise",
            ]))
            .unwrap()
            .command;
            assert_eq!(
                command,
                Command::Update {
                    reference: "unc://alpha/document/2-3".to_string(),
                    title: (flag == "--title").then(|| "guide".to_string()),
                    kind: (flag == "--kind").then(|| "guide".to_string()),
                    file: None,
                    rationale: "revise".to_string(),
                }
            );
        }
    }

    #[test]
    fn title_and_descriptions_render_on_one_line() {
        assert_eq!(one_line("one\n  two\tthree"), "one two three");
    }
}
