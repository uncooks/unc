use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::{OsStr, OsString},
    fs,
    future::Future,
    io::{self, BufRead, BufReader, Read},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use reqwest::{Method, StatusCode};
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use super::{
    invalid,
    list::{Entry, Key},
    valid_name, ConversationRecords, Provider,
};
use crate::{
    adapter::provider_server::{CodexServer, OpencodeServer, ServerError},
    agent_env::{agent_base_env, ProviderHomes},
    engine::agent_trash::TrashFiles,
    safe_remove::PinnedRoot,
};

const CONVERSATION_REQUEST_TIMEOUT: Duration = Duration::from_secs(180);
const CODEX_PAGE_SIZE: u32 = 1_000;
const OPENCODE_PAGE_SIZE: usize = 1_000_000;
const MAX_OPENCODE_LIST_BYTES: usize = 256 * 1024 * 1024;
const MAX_CLAUDE_ROW_BYTES: usize = 32 * 1024 * 1024;
const CODEX_SOURCE_KINDS: &[&str] = &[
    "cli",
    "vscode",
    "exec",
    "appServer",
    "subAgent",
    "subAgentReview",
    "subAgentCompact",
    "subAgentThreadSpawn",
    "subAgentOther",
    "unknown",
];

#[derive(Clone, Debug)]
pub(in crate::engine) struct Conversation {
    pub id: String,
    pub cwd: Option<PathBuf>,
    pub created_ms: Option<i64>,
    pub(in crate::engine) parent: Option<String>,
}

pub(in crate::engine) struct CompleteInventory {
    provider: Provider,
    sessions: BTreeMap<String, Conversation>,
}

impl CompleteInventory {
    pub(in crate::engine) fn new(provider: Provider) -> Self {
        Self {
            provider,
            sessions: BTreeMap::new(),
        }
    }

    pub(in crate::engine) fn insert(&mut self, mut session: Conversation) {
        if let Some(prior) = self.sessions.get(&session.id) {
            if self.provider == Provider::Claude && prior.cwd != session.cwd {
                session.cwd = None;
            }
        }
        self.sessions.insert(session.id.clone(), session);
    }

    pub(in crate::engine) fn provider(&self) -> Provider {
        self.provider
    }

    pub(in crate::engine) fn values(&self) -> impl Iterator<Item = &Conversation> {
        self.sessions.values()
    }

    fn contains(&self, id: &str) -> bool {
        self.sessions.contains_key(id)
    }
}

#[derive(Debug, thiserror::Error)]
pub(in crate::engine) enum ProviderError {
    #[error(transparent)]
    Server(#[from] ServerError),
    #[error("could not start provider: {0}")]
    Unavailable(ServerError),
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error("Codex did not confirm the runtime SQLite store")]
    CodexStore,
    #[error("the provider still has the conversation after deletion")]
    NotDeleted,
    #[error("provider inventory is incomplete")]
    Incomplete,
    #[error("the legacy ID exists in both UUID providers")]
    Ambiguous,
}

fn codex_uuid(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok_and(|parsed| parsed.to_string() == id && !parsed.is_nil())
}

fn opencode_id(id: &str) -> bool {
    valid_name(id)
        && id
            .strip_prefix("ses_")
            .is_some_and(|suffix| !suffix.is_empty())
}

trait CodexRpc {
    fn call(
        &mut self,
        method: &str,
        params: Value,
    ) -> impl Future<Output = Result<Value, ServerError>> + Send;
}

impl CodexRpc for CodexServer {
    async fn call(&mut self, method: &str, params: Value) -> Result<Value, ServerError> {
        self.rpc_with_timeout(method, params, DELETE_REQUEST_TIMEOUT)
            .await
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadRow {
    id: String,
    cwd: PathBuf,
    created_at: i64,
}

async fn read_codex_inventory(
    rpc: &mut impl CodexRpc,
    ancestor: Option<&str>,
) -> Result<CompleteInventory, ProviderError> {
    let list = async {
        let mut inventory = CompleteInventory::new(Provider::Codex);
        for archived in [false, true] {
            let mut cursor: Option<String> = None;
            let mut cursors = BTreeSet::new();
            loop {
                let mut params = json!({
                    "archived": archived, "cursor": cursor, "limit": CODEX_PAGE_SIZE,
                    "modelProviders": [], "sourceKinds": CODEX_SOURCE_KINDS,
                });
                if let Some(ancestor) = ancestor {
                    params["ancestorThreadId"] = json!(ancestor);
                }
                let response = rpc.call("thread/list", params).await?;
                let data = response["data"]
                    .as_array()
                    .ok_or(ServerError::InvalidResponse)?;
                for thread in data {
                    let row: ThreadRow = serde_json::from_value(thread.clone())
                        .map_err(|_| ServerError::InvalidResponse)?;
                    if !codex_uuid(&row.id) || Some(row.id.as_str()) == ancestor {
                        return Err(ServerError::InvalidResponse.into());
                    }
                    inventory.insert(Conversation {
                        id: row.id,
                        cwd: row.cwd.is_absolute().then_some(row.cwd),
                        created_ms: Some(
                            row.created_at
                                .checked_mul(1_000)
                                .ok_or(ServerError::InvalidResponse)?,
                        ),
                        parent: None,
                    });
                }
                match response.get("nextCursor") {
                    Some(Value::Null) => break,
                    Some(Value::String(next))
                        if !next.is_empty() && cursors.insert(next.clone()) =>
                    {
                        cursor = Some(next.clone());
                    }
                    _ => return Err(ServerError::InvalidResponse.into()),
                }
            }
        }
        Ok(inventory)
    };
    tokio::time::timeout(CONVERSATION_REQUEST_TIMEOUT, list)
        .await
        .map_err(|_| ServerError::Timeout)?
}

async fn verify_codex_store(rpc: &mut impl CodexRpc, expected: &Path) -> Result<(), ProviderError> {
    let config = rpc
        .call("config/read", json!({"excludeOrigins": true}))
        .await?;
    if config["config"]["sqlite_home"].as_str().map(Path::new) != Some(expected) {
        return Err(ProviderError::CodexStore);
    }
    Ok(())
}

pub(in crate::engine) struct CodexInventory {
    server: CodexServer,
    pub inventory: Arc<CompleteInventory>,
}

impl CodexInventory {
    pub(in crate::engine) async fn open(homes: &ProviderHomes) -> Result<Self, ProviderError> {
        Self::open_with(OsStr::new("codex"), homes, agent_base_env(&[])).await
    }

    async fn open_with(
        binary: &OsStr,
        homes: &ProviderHomes,
        env: Vec<(std::ffi::OsString, std::ffi::OsString)>,
    ) -> Result<Self, ProviderError> {
        let mut server = CodexServer::start_with(binary, homes, env).await?;
        let initial = async {
            verify_codex_store(&mut server, &homes.codex_sqlite).await?;
            // A complete pass also indexes rollouts omitted by ancestor-only
            // queries. Never trust a link list without this pass.
            read_codex_inventory(&mut server, None).await
        }
        .await;
        match initial {
            Ok(inventory) => Ok(Self {
                server,
                inventory: Arc::new(inventory),
            }),
            Err(error) => {
                server.close().await;
                Err(error)
            }
        }
    }

    pub(in crate::engine) async fn descendants(
        &mut self,
        id: &str,
    ) -> Result<Vec<Conversation>, ProviderError> {
        if !codex_uuid(id) {
            return Err(ServerError::InvalidResponse.into());
        }
        Ok(read_codex_inventory(&mut self.server, Some(id))
            .await?
            .sessions
            .into_values()
            .collect())
    }

    async fn into_inventory(self) -> Arc<CompleteInventory> {
        self.server.close().await;
        self.inventory
    }

    pub(in crate::engine) async fn close(self) {
        self.server.close().await;
    }
}

#[derive(Deserialize)]
struct OpencodeRow {
    id: String,
    directory: PathBuf,
    #[serde(rename = "parentID")]
    parent: Option<String>,
    time: OpencodeTime,
}

#[derive(Deserialize)]
struct OpencodeTime {
    created: i64,
}

fn opencode_snapshot(rows: Vec<OpencodeRow>) -> Result<CompleteInventory, ProviderError> {
    let mut inventory = CompleteInventory::new(Provider::Opencode);
    for row in rows {
        if !opencode_id(&row.id) || row.parent.as_deref().is_some_and(|id| !opencode_id(id)) {
            return Err(ServerError::InvalidResponse.into());
        }
        inventory.insert(Conversation {
            id: row.id,
            cwd: row.directory.is_absolute().then_some(row.directory),
            created_ms: Some(row.time.created),
            parent: row.parent,
        });
    }
    Ok(inventory)
}

async fn opencode_list_page(
    server: &OpencodeServer,
    route: String,
) -> Result<(Vec<OpencodeRow>, Option<i64>), ProviderError> {
    let mut response = server
        .request_with_timeout(Method::GET, &route, DELETE_REQUEST_TIMEOUT)
        .await?;
    if response.status() != StatusCode::OK {
        return Err(ServerError::InvalidResponse.into());
    }
    let next = response
        .headers()
        .get("x-next-cursor")
        .map(|value| {
            value
                .to_str()
                .ok()
                .and_then(|value| value.parse::<i64>().ok())
                .filter(|value| *value > 0)
                .ok_or(ServerError::InvalidResponse)
        })
        .transpose()?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| {
        if error.is_timeout() {
            ServerError::Timeout
        } else {
            ServerError::Transport
        }
    })? {
        if bytes.len().saturating_add(chunk.len()) > MAX_OPENCODE_LIST_BYTES {
            return Err(ServerError::InvalidResponse.into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok((
        serde_json::from_slice(&bytes).map_err(|_| ServerError::InvalidResponse)?,
        next,
    ))
}

async fn read_opencode_inventory<F>(
    page_size: usize,
    mut fetch: impl FnMut(String) -> F,
) -> Result<CompleteInventory, ProviderError>
where
    F: Future<Output = Result<(Vec<OpencodeRow>, Option<i64>), ProviderError>>,
{
    let mut rows = BTreeMap::new();
    let mut upper: Option<i64> = None;
    loop {
        let mut route = format!("/experimental/session?archived=true&limit={page_size}");
        if let Some(cursor) = upper {
            route.push_str(&format!("&cursor={cursor}"));
        }
        let (page, next) = fetch(route).await?;
        let prior_len = rows.len();
        rows.extend(page.into_iter().map(|row| (row.id.clone(), row)));
        let Some(next) = next else { break };
        // The API cursor is an exclusive timestamp, not an id. Overlap the
        // boundary millisecond so a page cannot silently skip tied rows.
        let overlap = next.checked_add(1).ok_or(ServerError::InvalidResponse)?;
        if rows.len() == prior_len || upper.is_some_and(|prior| overlap > prior) {
            return Err(ProviderError::Incomplete);
        }
        upper = Some(overlap);
    }
    opencode_snapshot(rows.into_values().collect())
}

/// The global list and cascading DELETE use the same parent IDs, including
/// children that have been archived or belong to a different project.
fn opencode_descendants(
    inventory: &CompleteInventory,
    root: &str,
) -> Result<Vec<Conversation>, ProviderError> {
    let mut by_parent = BTreeMap::<&str, Vec<&Conversation>>::new();
    for row in inventory.values() {
        if let Some(parent) = row.parent.as_deref() {
            by_parent.entry(parent).or_default().push(row);
        }
    }
    let mut descendants = Vec::new();
    let mut seen = BTreeSet::from([root]);
    let mut pending = vec![root];
    while let Some(parent) = pending.pop() {
        for row in by_parent.get(parent).into_iter().flatten() {
            if !seen.insert(row.id.as_str()) {
                return Err(ServerError::InvalidResponse.into());
            }
            pending.push(&row.id);
            descendants.push((*row).clone());
        }
    }
    Ok(descendants)
}

pub(in crate::engine) struct OpencodeInventory {
    server: OpencodeServer,
    pub inventory: Arc<CompleteInventory>,
}

impl OpencodeInventory {
    pub(in crate::engine) async fn open(homes: &ProviderHomes) -> Result<Self, ProviderError> {
        Self::open_with(OsStr::new("opencode"), homes, agent_base_env(&[])).await
    }

    async fn open_with(
        binary: &OsStr,
        homes: &ProviderHomes,
        env: Vec<(std::ffi::OsString, std::ffi::OsString)>,
    ) -> Result<Self, ProviderError> {
        let server = OpencodeServer::start_with(binary, homes, env).await?;
        let initial = tokio::time::timeout(
            CONVERSATION_REQUEST_TIMEOUT,
            read_opencode_inventory(OPENCODE_PAGE_SIZE, |route| {
                opencode_list_page(&server, route)
            }),
        )
        .await
        .unwrap_or(Err(ServerError::Timeout.into()));
        match initial {
            Ok(inventory) => Ok(Self {
                server,
                inventory: Arc::new(inventory),
            }),
            Err(error) => {
                server.close().await;
                Err(error)
            }
        }
    }

    pub(in crate::engine) fn descendants(
        &self,
        id: &str,
    ) -> Result<Vec<Conversation>, ProviderError> {
        if !opencode_id(id) {
            return Err(ServerError::InvalidResponse.into());
        }
        opencode_descendants(&self.inventory, id)
    }

    async fn into_inventory(self) -> Arc<CompleteInventory> {
        self.server.close().await;
        self.inventory
    }

    pub(in crate::engine) async fn close(self) {
        self.server.close().await;
    }
}

enum ClaudeRow {
    Data,
    Oversized,
    Eof,
}

fn read_claude_row(reader: &mut impl BufRead, bytes: &mut Vec<u8>) -> io::Result<ClaudeRow> {
    bytes.clear();
    let len = reader
        .by_ref()
        .take((MAX_CLAUDE_ROW_BYTES + 1) as u64)
        .read_until(b'\n', bytes)?;
    if len > MAX_CLAUDE_ROW_BYTES {
        if !bytes.ends_with(b"\n") {
            reader.skip_until(b'\n')?;
        }
        Ok(ClaudeRow::Oversized)
    } else if len == 0 {
        Ok(ClaudeRow::Eof)
    } else {
        Ok(ClaudeRow::Data)
    }
}

fn claude_conversation(file: fs::File, id: &str) -> io::Result<Conversation> {
    let mut reader = BufReader::new(file);
    let mut bytes = Vec::new();
    loop {
        match read_claude_row(&mut reader, &mut bytes)? {
            ClaudeRow::Data => {}
            ClaudeRow::Oversized => continue,
            ClaudeRow::Eof => break,
        }
        let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        if value["sessionId"].as_str() == Some(id) {
            if let Some(cwd) = value["cwd"].as_str().map(PathBuf::from) {
                let created_ms = value["timestamp"]
                    .as_str()
                    .and_then(|date| chrono::DateTime::parse_from_rfc3339(date).ok())
                    .map(|date| date.timestamp_millis());
                return Ok(Conversation {
                    id: id.into(),
                    cwd: cwd.is_absolute().then_some(cwd),
                    created_ms,
                    parent: None,
                });
            }
        }
    }
    Ok(Conversation {
        id: id.into(),
        cwd: None,
        created_ms: None,
        parent: None,
    })
}

pub(in crate::engine) fn claude_conversation_cwd(
    file: fs::File,
    id: &str,
) -> io::Result<Option<PathBuf>> {
    Ok(claude_conversation(file, id)?.cwd)
}

fn claude_entry_disappeared(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::NotFound
        || matches!(
            error.raw_os_error(),
            Some(libc::ELOOP) | Some(libc::ENOTDIR)
        )
}

fn open_claude_file(project: &PinnedRoot, name: &OsStr) -> io::Result<Option<fs::File>> {
    let regular = || match fs::symlink_metadata(project.descriptor_path().join(name)) {
        Ok(meta) => Ok(meta.is_file() && meta.nlink() == 1),
        Err(error) if claude_entry_disappeared(&error) => Ok(false),
        Err(error) => Err(error),
    };
    if !regular()? {
        return Ok(None);
    }
    match project.open_regular(Path::new(name)) {
        Ok(file) => Ok(Some(file)),
        Err(error) if claude_entry_disappeared(&error) || !regular()? => Ok(None),
        Err(error) => Err(error),
    }
}

const CLAUDE_AUX_DIRS: [&str; 2] = ["file-history", "session-env"];

fn optional_claude_dir(root: &PinnedRoot, path: &Path) -> io::Result<Option<PinnedRoot>> {
    match root.child(path, false) {
        Ok(dir) => Ok(Some(dir)),
        Err(error) if claude_entry_disappeared(&error) => Ok(None),
        Err(error) => Err(error),
    }
}

pub(in crate::engine) struct ClaudeInventory {
    config: Option<PinnedRoot>,
    projects: Option<PinnedRoot>,
    locations: BTreeMap<String, BTreeSet<OsString>>,
    pub inventory: Arc<CompleteInventory>,
}

impl ClaudeInventory {
    pub(in crate::engine) fn open(homes: &ProviderHomes) -> Result<Self, ProviderError> {
        let mut result = Self {
            config: optional_root(&homes.claude_config)?,
            projects: None,
            locations: BTreeMap::new(),
            inventory: Arc::new(CompleteInventory::new(Provider::Claude)),
        };
        let Some(config) = &result.config else {
            return Ok(result);
        };
        let Some(projects) = optional_claude_dir(config, Path::new("projects"))? else {
            return Ok(result);
        };
        for project in fs::read_dir(projects.descriptor_path())? {
            let project = project?;
            if !project.file_type()?.is_dir() {
                continue;
            }
            let project_name = project.file_name();
            let project = match projects.child(Path::new(&project_name), false) {
                Ok(project) => project,
                Err(error) if claude_entry_disappeared(&error) => continue,
                Err(error) => return Err(error.into()),
            };
            for session in fs::read_dir(project.descriptor_path())? {
                let session = session?;
                let name = session.file_name();
                let Some(text) = name.to_str() else {
                    continue;
                };
                if let Some(id) = text.strip_suffix(".jsonl").filter(|id| codex_uuid(id)) {
                    let Some(file) = open_claude_file(&project, &name)? else {
                        continue;
                    };
                    Arc::get_mut(&mut result.inventory)
                        .expect("inventory under construction")
                        .insert(claude_conversation(file, id)?);
                    result
                        .locations
                        .entry(id.into())
                        .or_default()
                        .insert(project_name.clone());
                } else if codex_uuid(text) && session.file_type()?.is_dir() {
                    // A subagent directory can remain after an interrupted
                    // deletion even if the primary transcript is gone.
                    result
                        .locations
                        .entry(text.into())
                        .or_default()
                        .insert(project_name.clone());
                }
            }
        }
        result.projects = Some(projects);
        Ok(result)
    }

    fn contains(&self, id: &str) -> io::Result<bool> {
        if self.locations.contains_key(id) {
            return Ok(true);
        }
        if let Some(config) = &self.config {
            for store in CLAUDE_AUX_DIRS {
                if optional_claude_dir(config, &Path::new(store).join(id))?.is_some() {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }
}

/// A retry caused by linked ownership or an explicit Codex refusal should
/// wait a day. Errors mean the provider could not complete its work.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(in crate::engine) enum Deletion {
    Gone,
    Deferred,
}

fn codex_missing(error: &ServerError, id: &str) -> bool {
    matches!(error, ServerError::Rpc { code: -32600, message }
        if message == &format!("no rollout found for thread id {id}")
            || message == &format!("thread not loaded: {id}"))
}

async fn codex_exists(rpc: &mut impl CodexRpc, id: &str) -> Result<bool, ProviderError> {
    match rpc
        .call(
            "thread/read",
            json!({"threadId": id, "includeTurns": false}),
        )
        .await
    {
        Ok(value) if value["thread"]["id"].as_str() == Some(id) => Ok(true),
        Ok(_) => Err(ServerError::InvalidResponse.into()),
        Err(error) if codex_missing(&error, id) => Ok(false),
        Err(error) => Err(error.into()),
    }
}

fn redacted_diagnostic(message: &str) -> String {
    let redacted = crate::redaction::redact_bytes(message.as_bytes());
    String::from_utf8_lossy(&redacted)
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(500)
        .collect()
}

async fn claim_descendants(
    files: &TrashFiles,
    records: &ConversationRecords,
    provider: Provider,
    removal: Uuid,
    repos: &Path,
    id: &str,
    descendants: Vec<Conversation>,
) -> io::Result<Option<Vec<Conversation>>> {
    let (records, repos, id) = (records.clone(), repos.to_owned(), id.to_owned());
    files
        .run(move || {
            Ok(records
                .claim_descendants(removal, provider, &id, &descendants, &repos)?
                .then_some(descendants))
        })
        .await?
}

async fn codex_delete(
    rpc: &mut impl CodexRpc,
    files: &TrashFiles,
    inventory: &CompleteInventory,
    records: &ConversationRecords,
    removal: Uuid,
    repos: &Path,
    id: &str,
) -> Result<Deletion, ProviderError> {
    if !codex_uuid(id) {
        return Err(ServerError::InvalidResponse.into());
    }
    let descendants = read_codex_inventory(rpc, Some(id))
        .await?
        .sessions
        .into_values()
        .collect::<Vec<_>>();
    let Some(descendants) = claim_descendants(
        files,
        records,
        Provider::Codex,
        removal,
        repos,
        id,
        descendants,
    )
    .await?
    else {
        return Ok(Deletion::Deferred);
    };
    let root_existed = codex_exists(rpc, id).await?;
    if descendants.is_empty() && !root_existed && !inventory.contains(id) {
        return Ok(Deletion::Gone);
    }
    let result = rpc.call("thread/delete", json!({"threadId": id})).await;
    let mut remains = codex_exists(rpc, id).await?;
    for child in descendants {
        remains |= codex_exists(rpc, &child.id).await?;
    }
    if !remains {
        // An unsuccessful delete and a read that contradicts the complete
        // inventory are not enough to settle a given-up ID.
        if result.as_ref().is_ok_and(|reply| reply == &json!({})) || !inventory.contains(id) {
            return Ok(Deletion::Gone);
        }
        return Err(ProviderError::NotDeleted);
    }
    match result {
        Err(ServerError::Rpc {
            code: -32600,
            message,
        }) => {
            tracing::warn!(%removal, conversation_id = id, diagnostic = %redacted_diagnostic(&message),
                "Codex refused conversation deletion");
            Ok(Deletion::Deferred)
        }
        Err(error) => Err(error.into()),
        Ok(reply) if reply == json!({}) => Err(ProviderError::NotDeleted),
        Ok(_) => Err(ServerError::InvalidResponse.into()),
    }
}

impl CodexInventory {
    /// An omitted header-only rollout or an orphan descendant can still be
    /// evidence of an exact legacy (UUID) conversation.
    pub(in crate::engine) async fn contains(&mut self, id: &str) -> Result<bool, ProviderError> {
        if !codex_uuid(id) {
            return Err(ServerError::InvalidResponse.into());
        }
        if self.inventory.contains(id) || codex_exists(&mut self.server, id).await? {
            return Ok(true);
        }
        Ok(!self.descendants(id).await?.is_empty())
    }

    pub(in crate::engine) async fn delete(
        &mut self,
        files: &TrashFiles,
        records: &ConversationRecords,
        removal: Uuid,
        repos: &Path,
        id: &str,
    ) -> Result<Deletion, ProviderError> {
        tokio::time::timeout(
            CONVERSATION_REQUEST_TIMEOUT,
            codex_delete(
                &mut self.server,
                files,
                &self.inventory,
                records,
                removal,
                repos,
                id,
            ),
        )
        .await
        .map_err(|_| ServerError::Timeout)?
    }
}

trait OpencodeRpc {
    fn session_request(
        &self,
        method: Method,
        id: &str,
    ) -> impl Future<Output = Result<(StatusCode, Option<Value>), ProviderError>> + Send;
}

impl OpencodeRpc for OpencodeServer {
    async fn session_request(
        &self,
        method: Method,
        id: &str,
    ) -> Result<(StatusCode, Option<Value>), ProviderError> {
        let response = self
            .request_with_timeout(method, &format!("/session/{id}"), DELETE_REQUEST_TIMEOUT)
            .await?;
        let status = response.status();
        let data = if status == StatusCode::OK {
            Some(response.json().await.map_err(|error| {
                if error.is_timeout() {
                    ServerError::Timeout
                } else {
                    ServerError::InvalidResponse
                }
            })?)
        } else {
            None
        };
        Ok((status, data))
    }
}

async fn opencode_exists(rpc: &impl OpencodeRpc, id: &str) -> Result<bool, ProviderError> {
    match rpc.session_request(Method::GET, id).await? {
        (StatusCode::NOT_FOUND, _) => Ok(false),
        (StatusCode::OK, Some(data)) if data["id"].as_str() == Some(id) => Ok(true),
        _ => Err(ServerError::InvalidResponse.into()),
    }
}

async fn opencode_delete_one(rpc: &impl OpencodeRpc, id: &str) -> Result<(), ProviderError> {
    let result = rpc.session_request(Method::DELETE, id).await;
    if !opencode_exists(rpc, id).await? {
        return Ok(());
    }
    match result {
        Ok((StatusCode::OK, Some(Value::Bool(_)))) => Err(ProviderError::NotDeleted),
        Ok(_) => Err(ServerError::InvalidResponse.into()),
        Err(error) => Err(error),
    }
}

#[allow(clippy::too_many_arguments)]
async fn opencode_delete(
    rpc: &impl OpencodeRpc,
    files: &TrashFiles,
    data_home: &Path,
    records: &ConversationRecords,
    removal: Uuid,
    repos: &Path,
    id: &str,
    descendants: Vec<Conversation>,
) -> Result<Deletion, ProviderError> {
    let Some(descendants) = claim_descendants(
        files,
        records,
        Provider::Opencode,
        removal,
        repos,
        id,
        descendants,
    )
    .await?
    else {
        return Ok(Deletion::Deferred);
    };
    if opencode_exists(rpc, id).await? {
        opencode_delete_one(rpc, id).await?;
        for child in &descendants {
            if opencode_exists(rpc, &child.id).await? {
                return Err(ProviderError::NotDeleted);
            }
        }
    } else {
        // A missing root cannot cascade. All surviving descendants were
        // checked and given up together, so delete the highest survivors.
        for child in &descendants {
            if opencode_exists(rpc, &child.id).await? {
                opencode_delete_one(rpc, &child.id).await?;
            }
        }
    }
    let (data_home, id) = (data_home.to_owned(), id.to_owned());
    files
        .run(move || delete_opencode_diffs(&data_home, &id, descendants))
        .await?
}

fn delete_opencode_diffs(
    data_home: &Path,
    id: &str,
    descendants: Vec<Conversation>,
) -> Result<Deletion, ProviderError> {
    let Some(data) = optional_root(data_home)? else {
        return Ok(Deletion::Gone);
    };
    let Some(diffs) = optional_child(&data, Path::new("opencode/storage/session_diff"))? else {
        return Ok(Deletion::Gone);
    };
    for conversation in std::iter::once(id).chain(descendants.iter().map(|child| child.id.as_str()))
    {
        let path = PathBuf::from(format!("{conversation}.json"));
        let file = match diffs.open_regular(&path) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        remove_known_file(&diffs, &path, &file)?;
    }
    Ok(Deletion::Gone)
}

impl OpencodeInventory {
    pub(in crate::engine) async fn delete(
        &self,
        files: &TrashFiles,
        homes: &ProviderHomes,
        records: &ConversationRecords,
        removal: Uuid,
        repos: &Path,
        id: &str,
    ) -> Result<Deletion, ProviderError> {
        let descendants = self.descendants(id)?;
        tokio::time::timeout(
            CONVERSATION_REQUEST_TIMEOUT,
            opencode_delete(
                &self.server,
                files,
                &homes.opencode_data,
                records,
                removal,
                repos,
                id,
                descendants,
            ),
        )
        .await
        .map_err(|_| ServerError::Timeout)?
    }
}

fn optional_root(path: &Path) -> io::Result<Option<PinnedRoot>> {
    match PinnedRoot::admit(path, false) {
        Ok(root) => Ok(Some(root)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn optional_child(root: &PinnedRoot, path: &Path) -> io::Result<Option<PinnedRoot>> {
    match root.child(path, false) {
        Ok(root) => Ok(Some(root)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn remove_known_file(root: &PinnedRoot, name: &Path, file: &fs::File) -> io::Result<()> {
    let stat = file.metadata()?;
    match root.remove_regular_if_identity(name, (stat.dev(), stat.ino())) {
        Ok(()) => root.sync_directory(),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

fn remove_claude_dir(parent: &PinnedRoot, name: &Path, dir: &PinnedRoot) -> io::Result<()> {
    let (device, inode) = dir.identity()?;
    parent.remove_dir_all_if_identity(name, device, inode)?;
    parent.sync_directory()
}

fn claude_subagent_is_foreign(file: fs::File, id: &str) -> io::Result<bool> {
    let mut reader = BufReader::new(file);
    let mut bytes = Vec::new();
    loop {
        match read_claude_row(&mut reader, &mut bytes)? {
            ClaudeRow::Data => {}
            ClaudeRow::Oversized => continue,
            ClaudeRow::Eof => return Ok(false),
        }
        if let Ok(row) = serde_json::from_slice::<Value>(&bytes) {
            if ["sessionId", "parentSessionId"]
                .into_iter()
                .filter_map(|key| row[key].as_str())
                .any(|session| session != id)
            {
                return Ok(true);
            }
        }
    }
}

fn protected_claude_subagents(subagents: &PinnedRoot, id: &str) -> io::Result<BTreeSet<OsString>> {
    let mut keep = BTreeSet::new();
    for entry in fs::read_dir(subagents.descriptor_path())? {
        let name = entry?.file_name();
        let Some(stem) = name.to_str().and_then(|name| name.strip_suffix(".jsonl")) else {
            continue;
        };
        if let Some(file) = open_claude_file(subagents, &name)? {
            if claude_subagent_is_foreign(file, id)? {
                keep.insert(format!("{stem}.meta.json").into());
                keep.insert(name);
            }
        }
    }
    Ok(keep)
}

fn remove_claude_project_artifacts(project: &PinnedRoot, id: &str) -> io::Result<()> {
    let name = Path::new(id);
    let Some(session) = optional_claude_dir(project, name)? else {
        return Ok(());
    };
    let subagents_name = OsStr::new("subagents");
    if let Some(subagents) = optional_claude_dir(&session, Path::new(subagents_name))? {
        let keep = protected_claude_subagents(&subagents, id)?;
        if !keep.is_empty() {
            subagents.clear_children_except(|name| keep.contains(name))?;
            subagents.sync_directory()?;
            session.clear_children_except(|name| name == subagents_name)?;
            return session.sync_directory();
        }
    }
    remove_claude_dir(project, name, &session)
}

impl ClaudeInventory {
    pub(in crate::engine) fn delete(
        &self,
        records: &ConversationRecords,
        removal: Uuid,
        repos: &Path,
        id: &str,
    ) -> Result<Deletion, ProviderError> {
        if !codex_uuid(id) {
            return Err(invalid("invalid Claude session ID").into());
        }
        if !records.claim_descendants(removal, Provider::Claude, id, &[], repos)? {
            return Ok(Deletion::Deferred);
        }
        self.delete_files(id, || Ok(()))?;
        Ok(Deletion::Gone)
    }

    fn delete_files(
        &self,
        id: &str,
        before_transcripts: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        let session_id = Path::new(id);
        if let Some(config) = &self.config {
            for store in CLAUDE_AUX_DIRS {
                if let Some(parent) = optional_claude_dir(config, Path::new(store))? {
                    if let Some(dir) = optional_claude_dir(&parent, session_id)? {
                        remove_claude_dir(&parent, session_id, &dir)?;
                    }
                }
            }
        }
        if let (Some(projects), Some(locations)) = (&self.projects, self.locations.get(id)) {
            for location in locations {
                if let Some(project) = optional_claude_dir(projects, Path::new(location))? {
                    remove_claude_project_artifacts(&project, id)?;
                }
            }
            // Keep the transcript discoverable until associated data is gone.
            before_transcripts()?;
            let transcript = OsString::from(format!("{id}.jsonl"));
            for location in locations {
                if let Some(project) = optional_claude_dir(projects, Path::new(location))? {
                    if let Some(file) = open_claude_file(&project, &transcript)? {
                        remove_known_file(&project, Path::new(&transcript), &file)?;
                    }
                }
            }
        }
        Ok(())
    }
}

/// Resolve old untyped claims without guessing between the two UUID
/// providers. A UUID is absent only when both sources returned a complete
/// answer (including Codex direct read/ancestor checks).
async fn resolve_legacy_provider(
    files: &TrashFiles,
    id: &str,
    claude: Option<Arc<ClaudeInventory>>,
    codex: Option<&mut CodexInventory>,
) -> Result<Option<Provider>, ProviderError> {
    if opencode_id(id) {
        return Ok(Some(Provider::Opencode));
    }
    if !codex_uuid(id) {
        return Err(invalid("unrecognized legacy conversation ID").into());
    }
    let claude = claude.ok_or(ProviderError::Incomplete)?;
    let candidate = id.to_owned();
    if files.run(move || claude.contains(&candidate)).await?? {
        return Ok(Some(Provider::Claude));
    }
    let codex = codex.ok_or(ProviderError::Incomplete)?;
    Ok(codex.contains(id).await?.then_some(Provider::Codex))
}

pub(in crate::engine) async fn list_provider_conversations(
    provider: Provider,
    homes: ProviderHomes,
    files: crate::blocking::BlockingExecutor,
) -> Result<Arc<CompleteInventory>, ProviderError> {
    match provider {
        Provider::Claude => files
            .run(move || ClaudeInventory::open(&homes).map(|store| store.inventory))
            .await
            .map_err(io::Error::other)?,
        Provider::Codex => Ok(CodexInventory::open(&homes).await?.into_inventory().await),
        Provider::Opencode => Ok(OpencodeInventory::open(&homes)
            .await?
            .into_inventory()
            .await),
    }
}

/// Keep the opened providers together for one worker pass. An unavailable
/// provider leaves its work pending without preventing the other providers.
#[derive(Default)]
pub(in crate::engine) struct DeletionProviders {
    pub claude: Option<Arc<ClaudeInventory>>,
    pub codex: Option<CodexInventory>,
    pub opencode: Option<OpencodeInventory>,
}

impl DeletionProviders {
    pub(in crate::engine) async fn open(
        &mut self,
        provider: Provider,
        homes: &ProviderHomes,
        files: &TrashFiles,
    ) -> Result<(), ProviderError> {
        match provider {
            Provider::Claude => {
                let homes = homes.clone();
                let store = files
                    .run(move || ClaudeInventory::open(&homes))
                    .await
                    .map_err(io::Error::other)??;
                self.claude = Some(Arc::new(store));
            }
            Provider::Codex => self.codex = Some(CodexInventory::open(homes).await?),
            Provider::Opencode => self.opencode = Some(OpencodeInventory::open(homes).await?),
        }
        Ok(())
    }

    pub(in crate::engine) fn inventory(
        &self,
        provider: Provider,
    ) -> Option<Arc<CompleteInventory>> {
        match provider {
            Provider::Claude => self.claude.as_ref().map(|store| store.inventory.clone()),
            Provider::Codex => self.codex.as_ref().map(|store| store.inventory.clone()),
            Provider::Opencode => self.opencode.as_ref().map(|store| store.inventory.clone()),
        }
    }

    /// The UUID providers share exact ID syntax. Need Codex only after a
    /// complete Claude answer cannot find the conversation.
    pub(in crate::engine) async fn legacy_needs_codex(
        &self,
        files: &TrashFiles,
        id: &str,
    ) -> Result<bool, ProviderError> {
        let claude = self.claude.clone().ok_or(ProviderError::Incomplete)?;
        let id = id.to_owned();
        Ok(!files
            .run(move || claude.contains(&id))
            .await
            .map_err(io::Error::other)??)
    }

    pub(in crate::engine) fn legacy_first_provider(id: &str) -> Result<Provider, ProviderError> {
        if opencode_id(id) {
            Ok(Provider::Opencode)
        } else if codex_uuid(id) {
            Ok(Provider::Claude)
        } else {
            Err(invalid("unrecognized legacy conversation ID").into())
        }
    }

    /// Resolve and persist a legacy provider before a destructive call. Only
    /// confirmed absence settles an exact ID, which remains fenced until its
    /// removal record is retired. Newly claimed descendants also remain in
    /// the record for future verification (including their auxiliary files).
    pub(in crate::engine) async fn delete_claim(
        &mut self,
        files: &TrashFiles,
        homes: &ProviderHomes,
        records: &ConversationRecords,
        removal: Uuid,
        repos: &Path,
        id: &str,
    ) -> Result<Deletion, ProviderError> {
        let lookup = records.clone();
        let record = files
            .run(move || lookup.removal(removal))
            .await??
            .ok_or(ProviderError::Incomplete)?;
        if record.cutoff_seconds.is_none() {
            return Err(ProviderError::Incomplete);
        }
        let known = record
            .conversations
            .get(id)
            .ok_or(ProviderError::Incomplete)?;
        if record.settled_conversations.contains(id) {
            return Ok(Deletion::Gone);
        }
        let provider = match known {
            Some(provider) => *provider,
            None => {
                match resolve_legacy_provider(files, id, self.claude.clone(), self.codex.as_mut())
                    .await?
                {
                    Some(provider) => {
                        let (records, id) = (records.clone(), id.to_owned());
                        files
                            .run(move || records.resolve_provider(removal, &id, provider))
                            .await??;
                        provider
                    }
                    None => {
                        let (records, id) = (records.clone(), id.to_owned());
                        files
                            .run(move || records.settle_conversation(removal, &id))
                            .await??;
                        return Ok(Deletion::Gone);
                    }
                }
            }
        };
        let outcome = match provider {
            Provider::Claude => {
                let claude = self.claude.clone().ok_or(ProviderError::Incomplete)?;
                let (records, repos, id) = (records.clone(), repos.to_owned(), id.to_owned());
                files
                    .run(move || claude.delete(&records, removal, &repos, &id))
                    .await
                    .map_err(io::Error::other)??
            }
            Provider::Codex => {
                self.codex
                    .as_mut()
                    .ok_or(ProviderError::Incomplete)?
                    .delete(files, records, removal, repos, id)
                    .await?
            }
            Provider::Opencode => {
                self.opencode
                    .as_ref()
                    .ok_or(ProviderError::Incomplete)?
                    .delete(files, homes, records, removal, repos, id)
                    .await?
            }
        };
        if outcome == Deletion::Gone {
            let (records, id) = (records.clone(), id.to_owned());
            files
                .run(move || records.settle_conversation(removal, &id))
                .await??;
        }
        Ok(outcome)
    }

    pub(in crate::engine) async fn close(self) {
        tokio::join!(
            async {
                if let Some(server) = self.codex {
                    server.close().await;
                }
            },
            async {
                if let Some(server) = self.opencode {
                    server.close().await;
                }
            },
        );
    }
}

const DELETE_REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const DELETE_ITEM_TIMEOUT: Duration = Duration::from_secs(45);
const DELETE_PASS_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const DELETE_SERVER_CLOSE_BUDGET: Duration = Duration::from_secs(4);

type ConversationLocation = (Provider, String, PathBuf);

pub(in crate::engine) async fn list_conversations(
    provider: Provider,
    homes: ProviderHomes,
    files: crate::blocking::BlockingExecutor,
) -> Result<Vec<ConversationLocation>, ProviderError> {
    let inventory = list_provider_conversations(provider, homes, files).await?;
    Ok(inventory
        .values()
        .filter_map(|row| Some((provider, row.id.clone(), row.cwd.clone()?)))
        .collect())
}

async fn exact_codex_delete(rpc: &mut impl CodexRpc, id: &str) -> Result<(), ProviderError> {
    if !codex_exists(rpc, id).await? {
        return Ok(());
    }
    let reply = rpc.call("thread/delete", json!({"threadId": id})).await?;
    if reply != json!({}) {
        return Err(ServerError::InvalidResponse.into());
    }
    if codex_exists(rpc, id).await? {
        return Err(ProviderError::NotDeleted);
    }
    Ok(())
}

async fn exact_opencode_delete(rpc: &impl OpencodeRpc, id: &str) -> Result<(), ProviderError> {
    if !opencode_exists(rpc, id).await? {
        return Ok(());
    }
    match rpc.session_request(Method::DELETE, id).await? {
        (StatusCode::OK, Some(Value::Bool(true))) | (StatusCode::NOT_FOUND, _) => {}
        (StatusCode::OK, Some(Value::Bool(false))) => return Err(ProviderError::NotDeleted),
        _ => return Err(ServerError::InvalidResponse.into()),
    }
    if opencode_exists(rpc, id).await? {
        return Err(ProviderError::NotDeleted);
    }
    Ok(())
}

fn visit_claude_exact(
    homes: &ProviderHomes,
    id: &str,
    delete: bool,
) -> Result<bool, ProviderError> {
    fn visit(
        root: &PinnedRoot,
        id: &Path,
        transcript: Option<&Path>,
        delete: bool,
    ) -> io::Result<bool> {
        let session = optional_child(root, id)?;
        let file = match transcript.map(|name| root.open_regular(name)) {
            Some(Ok(file)) => Some(file),
            Some(Err(error)) if error.kind() != io::ErrorKind::NotFound => return Err(error),
            _ => None,
        };
        let present = session.is_some() || file.is_some();
        if delete {
            if let Some(session) = session {
                remove_claude_dir(root, id, &session)?;
            }
            if let (Some(name), Some(file)) = (transcript, file) {
                remove_known_file(root, name, &file)?;
            }
        }
        Ok(present)
    }

    let Some(config) = optional_root(&homes.claude_config)? else {
        return Ok(false);
    };
    let name = Path::new(id);
    let mut present = false;
    for store in CLAUDE_AUX_DIRS {
        if let Some(parent) = optional_child(&config, Path::new(store))? {
            present |= visit(&parent, name, None, delete)?;
        }
    }
    if let Some(projects) = optional_child(&config, Path::new("projects"))? {
        let transcript = PathBuf::from(format!("{id}.jsonl"));
        for entry in fs::read_dir(projects.descriptor_path())? {
            let entry = entry?;
            if !entry.file_type()?.is_dir() {
                continue;
            }
            if let Some(project) = optional_child(&projects, Path::new(&entry.file_name()))? {
                present |= visit(&project, name, Some(&transcript), delete)?;
            }
        }
    }
    Ok(present)
}

#[derive(Default)]
struct ExactServers {
    codex: Option<CodexServer>,
    opencode: Option<OpencodeServer>,
    attempted: BTreeSet<Provider>,
}

impl ExactServers {
    async fn codex(&mut self, homes: &ProviderHomes) -> Result<&mut CodexServer, ProviderError> {
        if self.attempted.insert(Provider::Codex) {
            let mut server =
                CodexServer::start_with(OsStr::new("codex"), homes, agent_base_env(&[]))
                    .await
                    .map_err(ProviderError::Unavailable)?;
            match verify_codex_store(&mut server, &homes.codex_sqlite).await {
                Ok(()) => self.codex = Some(server),
                Err(error) => {
                    server.close().await;
                    return Err(error);
                }
            }
        }
        self.codex.as_mut().ok_or(ProviderError::Incomplete)
    }

    async fn opencode(&mut self, homes: &ProviderHomes) -> Result<&OpencodeServer, ProviderError> {
        if self.attempted.insert(Provider::Opencode) {
            self.opencode = Some(
                OpencodeServer::start_with(OsStr::new("opencode"), homes, agent_base_env(&[]))
                    .await
                    .map_err(ProviderError::Unavailable)?,
            );
        }
        self.opencode.as_ref().ok_or(ProviderError::Incomplete)
    }

    async fn close(&mut self, provider: Provider) {
        match provider {
            Provider::Codex => {
                if let Some(server) = self.codex.take() {
                    server.close().await;
                }
            }
            Provider::Opencode => {
                if let Some(server) = self.opencode.take() {
                    server.close().await;
                }
            }
            Provider::Claude => {}
        }
    }
}

async fn deadline_result<T>(
    deadline: tokio::time::Instant,
    work: impl Future<Output = Result<T, ProviderError>>,
) -> Result<T, ProviderError> {
    tokio::time::timeout_at(deadline, work)
        .await
        .map_err(|_| ServerError::Timeout)?
}

trait DeletePass {
    fn delete(
        &mut self,
        homes: &Arc<ProviderHomes>,
        key: &Key,
        provider: &mut Provider,
    ) -> impl Future<Output = Result<(), ProviderError>> + Send;

    fn stop(&mut self, provider: Provider) -> impl Future<Output = ()> + Send;
}

impl DeletePass for ExactServers {
    async fn stop(&mut self, provider: Provider) {
        self.close(provider).await;
    }

    async fn delete(
        &mut self,
        homes: &Arc<ProviderHomes>,
        key: &Key,
        provider: &mut Provider,
    ) -> Result<(), ProviderError> {
        static FILES: std::sync::LazyLock<crate::blocking::BlockingExecutor> =
            std::sync::LazyLock::new(|| {
                crate::blocking::BlockingExecutor::named("provider deletion", 1)
            });
        let id = key.id.as_str();
        let claude = |delete| {
            let (homes, id) = (homes.clone(), id.to_owned());
            FILES.run(move || visit_claude_exact(&homes, &id, delete))
        };
        *provider = match key.provider {
            Some(typed) => typed,
            None if opencode_id(id) => Provider::Opencode,
            None if codex_uuid(id) => {
                let has_claude = claude(false).await.map_err(io::Error::other)??;
                *provider = Provider::Codex;
                let has_codex = codex_exists(self.codex(homes).await?, id).await?;
                match (has_claude, has_codex) {
                    (true, false) => Provider::Claude,
                    (false, true) => Provider::Codex,
                    (false, false) => return Ok(()),
                    (true, true) => return Err(ProviderError::Ambiguous),
                }
            }
            None => return Err(invalid("unrecognized legacy conversation ID").into()),
        };
        match *provider {
            Provider::Claude if codex_uuid(id) => {
                claude(true).await.map_err(io::Error::other)??;
                if claude(false).await.map_err(io::Error::other)?? {
                    return Err(ProviderError::NotDeleted);
                }
            }
            Provider::Codex if codex_uuid(id) => {
                exact_codex_delete(self.codex(homes).await?, id).await?
            }
            Provider::Opencode if opencode_id(id) => {
                exact_opencode_delete(self.opencode(homes).await?, id).await?;
                let (homes, id) = (homes.clone(), id.to_owned());
                FILES
                    .run(move || delete_opencode_diffs(&homes.opencode_data, &id, Vec::new()))
                    .await
                    .map_err(io::Error::other)??;
            }
            _ => return Err(invalid("invalid conversation ID for provider").into()),
        }
        Ok(())
    }
}

#[allow(dead_code)]
pub(crate) async fn delete_conversations(entries: Vec<Entry>) -> BTreeSet<Key> {
    let homes = Arc::new(crate::agent_env::provider_homes().into_owned());
    run_delete_pass(entries, &homes, ExactServers::default()).await
}

async fn run_delete_pass(
    entries: Vec<Entry>,
    homes: &Arc<ProviderHomes>,
    mut pass: impl DeletePass,
) -> BTreeSet<Key> {
    use tokio::time::Instant;
    let mut gone = BTreeSet::new();
    let mut unavailable = BTreeSet::new();
    let deadline = Instant::now() + DELETE_PASS_TIMEOUT - DELETE_SERVER_CLOSE_BUDGET;
    for entry in entries {
        if Instant::now() >= deadline {
            tracing::warn!("conversation deletion reached its pass deadline");
            break;
        }
        let key = entry.key;
        let known = key
            .provider
            .or_else(|| opencode_id(&key.id).then_some(Provider::Opencode));
        if known.map_or_else(
            || unavailable.contains(&Provider::Claude) || unavailable.contains(&Provider::Codex),
            |provider| unavailable.contains(&provider),
        ) {
            continue;
        }
        let mut provider = known.unwrap_or(Provider::Claude);
        let item_deadline = deadline.min(Instant::now() + DELETE_ITEM_TIMEOUT);
        match deadline_result(item_deadline, pass.delete(homes, &key, &mut provider)).await {
            Ok(()) => {
                gone.insert(key);
            }
            Err(error) => {
                let diagnostic = match &error {
                    ProviderError::Server(ServerError::Rpc { message, .. }) => {
                        Some(redacted_diagnostic(message))
                    }
                    _ => None,
                };
                tracing::warn!(?provider, conversation_id = %key.id, %error, ?diagnostic, "conversation deletion deferred");
                if matches!(
                    error,
                    ProviderError::Server(ServerError::Timeout)
                        | ProviderError::Unavailable(_)
                        | ProviderError::CodexStore
                ) {
                    unavailable.insert(provider);
                    pass.stop(provider).await;
                }
            }
        }
    }
    pass.stop(Provider::Codex).await;
    pass.stop(Provider::Opencode).await;
    gone
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    const ROOT: &str = "11111111-1111-4111-8111-111111111111";
    const CHILD: &str = "22222222-2222-4222-8222-222222222222";
    const GRANDCHILD: &str = "33333333-3333-4333-8333-333333333333";

    struct FakeCodex {
        replies: VecDeque<Result<Value, ServerError>>,
        requests: Vec<(String, Value)>,
    }

    impl FakeCodex {
        fn new(replies: impl IntoIterator<Item = Result<Value, ServerError>>) -> Self {
            Self {
                replies: replies.into_iter().collect(),
                requests: Vec::new(),
            }
        }
    }

    impl CodexRpc for FakeCodex {
        async fn call(&mut self, method: &str, params: Value) -> Result<Value, ServerError> {
            self.requests.push((method.into(), params));
            self.replies.pop_front().expect("unexpected Codex request")
        }
    }

    fn codex_row(id: &str, cwd: &str) -> Value {
        json!({"id": id, "cwd": cwd, "createdAt": 5})
    }

    fn fixture_home(root: &Path) -> (ProviderHomes, Vec<(OsString, OsString)>) {
        let selectors = [
            ("HOME", "home"),
            ("CODEX_HOME", "codex"),
            ("CLAUDE_CONFIG_DIR", "claude"),
            ("CODEX_SQLITE_HOME", "codex-sqlite"),
            ("XDG_DATA_HOME", "xdg-data"),
            ("XDG_STATE_HOME", "xdg-state"),
            ("XDG_CONFIG_HOME", "xdg-config"),
            ("XDG_CACHE_HOME", "xdg-cache"),
            ("XDG_RUNTIME_DIR", "xdg-runtime"),
            ("OPENCODE_DB", "xdg-data/pinned.db"),
        ];
        for (key, path) in selectors {
            if key != "OPENCODE_DB" {
                fs::create_dir_all(root.join(path)).unwrap();
            }
        }
        let homes = ProviderHomes::from_env(
            |key| {
                selectors
                    .iter()
                    .find(|(name, _)| *name == key)
                    .map(|(_, path)| root.join(path).to_string_lossy().into_owned())
            },
            root,
            root.join("home"),
        );
        let mut env = selectors
            .into_iter()
            .map(|(key, path)| (key.into(), root.join(path).into_os_string()))
            .collect::<Vec<_>>();
        env.push(("PATH".into(), std::env::var_os("PATH").unwrap()));
        env.push(("OPENCODE_DISABLE_AUTOUPDATE".into(), "true".into()));
        (homes, env)
    }

    fn queued_deletion(
        root: &Path,
        provider: Option<Provider>,
        id: &str,
    ) -> (ConversationRecords, Uuid) {
        use super::super::RemovalRecord;
        let runtime = PinnedRoot::admit(&root.join("runtime"), true).unwrap();
        let records = ConversationRecords::new(runtime);
        records.import_legacy(&[]).unwrap();
        let removal = Uuid::new_v4();
        let agent = crate::types::AgentId::new("41");
        records
            .update_removal(removal, Some(RemovalRecord::new(&agent)), |record| {
                record.schedule_search(4_000_000_000_999);
                record.conversations.insert(id.to_owned(), provider);
                Ok(())
            })
            .unwrap();
        (records, removal)
    }

    #[tokio::test]
    async fn codex_refuses_forks_attachments_and_live_writers_without_bypassing_them() {
        let dir = tempfile::tempdir().unwrap();
        let (records, removal) = queued_deletion(dir.path(), Some(Provider::Codex), ROOT);
        for diagnostic in [
            "cannot delete thread: forked history still references it",
            "cannot delete thread while attached thread exists",
            "thread already has an active writer",
        ] {
            let empty = || Ok(json!({"data": [], "nextCursor": null}));
            let present = || Ok(json!({"thread": {"id": ROOT}}));
            let mut rpc = FakeCodex::new([
                empty(),
                empty(),
                present(),
                Err(ServerError::Rpc {
                    code: -32600,
                    message: diagnostic.into(),
                }),
                present(),
            ]);
            assert_eq!(
                codex_delete(
                    &mut rpc,
                    &TrashFiles::start().unwrap(),
                    &CompleteInventory::new(Provider::Codex),
                    &records,
                    removal,
                    Path::new("/repos"),
                    ROOT
                )
                .await
                .unwrap(),
                Deletion::Deferred
            );
            assert_eq!(
                rpc.requests
                    .iter()
                    .map(|(name, _)| name.as_str())
                    .collect::<Vec<_>>(),
                [
                    "thread/list",
                    "thread/list",
                    "thread/read",
                    "thread/delete",
                    "thread/read"
                ]
            );
            assert!(!rpc.requests[3]
                .1
                .as_object()
                .unwrap()
                .contains_key("savedSideChatIds"));
        }
    }

    #[tokio::test]
    async fn codex_absence_after_refusal_cannot_contradict_its_complete_list() {
        let dir = tempfile::tempdir().unwrap();
        let (records, removal) = queued_deletion(dir.path(), Some(Provider::Codex), ROOT);
        let empty = || Ok(json!({"data": [], "nextCursor": null}));
        let mut rpc = FakeCodex::new([
            empty(),
            empty(),
            Ok(json!({"thread": {"id": ROOT}})),
            Err(ServerError::Rpc {
                code: -32600,
                message: "refused".into(),
            }),
            Err(ServerError::Rpc {
                code: -32600,
                message: format!("thread not loaded: {ROOT}"),
            }),
        ]);
        let mut original = CompleteInventory::new(Provider::Codex);
        original.insert(Conversation {
            id: ROOT.into(),
            cwd: Some("/repos/agents/41/scratch".into()),
            created_ms: Some(5_000),
            parent: None,
        });
        assert!(matches!(
            codex_delete(
                &mut rpc,
                &TrashFiles::start().unwrap(),
                &original,
                &records,
                removal,
                Path::new("/repos"),
                ROOT
            )
            .await,
            Err(ProviderError::NotDeleted)
        ));
    }

    #[tokio::test]
    async fn codex_never_deletes_after_an_incomplete_descendant_answer() {
        let dir = tempfile::tempdir().unwrap();
        let (records, removal) = queued_deletion(dir.path(), Some(Provider::Codex), ROOT);
        let mut rpc = FakeCodex::new([
            Ok(json!({"data": [codex_row(CHILD, "/not-owned")], "nextCursor": "more"})),
            Err(ServerError::Rpc {
                code: -32601,
                message: "method not found".into(),
            }),
        ]);
        assert!(codex_delete(
            &mut rpc,
            &TrashFiles::start().unwrap(),
            &CompleteInventory::new(Provider::Codex),
            &records,
            removal,
            Path::new("/repos"),
            ROOT
        )
        .await
        .is_err());
        assert!(rpc.requests.iter().all(|(m, _)| m == "thread/list"));
    }

    #[tokio::test]
    async fn codex_checks_orphan_descendants_even_if_its_root_is_gone() {
        let dir = tempfile::tempdir().unwrap();
        let (records, removal) = queued_deletion(dir.path(), Some(Provider::Codex), ROOT);
        let empty = || Ok(json!({"data": [], "nextCursor": null}));
        let absent = |id| {
            Err(ServerError::Rpc {
                code: -32600,
                message: format!("no rollout found for thread id {id}"),
            })
        };
        let mut already_gone = FakeCodex::new([empty(), empty(), absent(ROOT)]);
        assert_eq!(
            codex_delete(
                &mut already_gone,
                &TrashFiles::start().unwrap(),
                &CompleteInventory::new(Provider::Codex),
                &records,
                removal,
                Path::new("/repos"),
                ROOT
            )
            .await
            .unwrap(),
            Deletion::Gone
        );
        assert!(already_gone
            .requests
            .iter()
            .all(|(m, _)| m != "thread/delete"));
        let mut orphan = FakeCodex::new([
            Ok(json!({"data": [codex_row(CHILD, "relative-location")], "nextCursor": null})),
            Ok(json!({"data": [codex_row(GRANDCHILD, "/outsider")], "nextCursor": null})),
            absent(ROOT),
            Ok(json!({})),
            absent(ROOT),
            absent(CHILD),
            absent(GRANDCHILD),
        ]);
        assert_eq!(
            codex_delete(
                &mut orphan,
                &TrashFiles::start().unwrap(),
                &CompleteInventory::new(Provider::Codex),
                &records,
                removal,
                Path::new("/repos"),
                ROOT
            )
            .await
            .unwrap(),
            Deletion::Gone
        );
        assert!(records
            .removal(removal)
            .unwrap()
            .unwrap()
            .conversations
            .contains_key(CHILD));
        assert!(records
            .removal(removal)
            .unwrap()
            .unwrap()
            .conversations
            .contains_key(GRANDCHILD));
    }

    #[tokio::test(start_paused = true)]
    async fn codex_conversation_list_has_an_overall_timeout() {
        struct NoAnswer;
        impl CodexRpc for NoAnswer {
            async fn call(&mut self, _: &str, _: Value) -> Result<Value, ServerError> {
                std::future::pending().await
            }
        }
        assert!(matches!(
            read_codex_inventory(&mut NoAnswer, None).await,
            Err(ProviderError::Server(ServerError::Timeout))
        ));
    }

    #[tokio::test]
    async fn codex_duplicate_and_relative_rows_do_not_prevent_search() {
        let dir = tempfile::tempdir().unwrap();
        let (records, removal) = queued_deletion(dir.path(), Some(Provider::Codex), ROOT);
        let mut rpc = FakeCodex::new([
            Ok(
                json!({"data": [codex_row(CHILD, "relative"), codex_row(GRANDCHILD, "/repos/worktrees/r/41")], "nextCursor": null}),
            ),
            Ok(
                json!({"data": [codex_row(GRANDCHILD, "/repos/worktrees/r/41")], "nextCursor": null}),
            ),
        ]);
        let list = read_codex_inventory(&mut rpc, None).await.unwrap();
        assert_eq!(list.values().count(), 2);
        assert!(list.sessions[CHILD].cwd.is_none());
        records
            .settle_searches(Path::new("/repos"), &list, &BTreeSet::from([removal]))
            .unwrap();
        assert_eq!(
            records
                .removal(removal)
                .unwrap()
                .unwrap()
                .conversations
                .into_keys()
                .collect::<Vec<_>>(),
            [ROOT, GRANDCHILD]
        );
    }

    struct FakeOpencode(
        std::sync::Mutex<VecDeque<(Method, &'static str, StatusCode, Option<Value>)>>,
    );

    impl OpencodeRpc for FakeOpencode {
        async fn session_request(
            &self,
            method: Method,
            id: &str,
        ) -> Result<(StatusCode, Option<Value>), ProviderError> {
            let (expected, session, status, response) = self
                .0
                .lock()
                .unwrap()
                .pop_front()
                .expect("unexpected OpenCode request");
            assert_eq!((method, id), (expected, session));
            Ok((status, response))
        }
    }

    #[tokio::test]
    async fn exact_codex_deletion_requires_absence_and_never_bypasses_a_refusal() {
        let present = || Ok(json!({"thread": {"id": ROOT}}));
        let missing = || {
            Err(ServerError::Rpc {
                code: -32600,
                message: format!("no rollout found for thread id {ROOT}"),
            })
        };
        for (replies, gone, requests) in [
            (vec![missing()], true, 1),
            (vec![present(), Ok(json!({})), missing()], true, 3),
            (vec![present(), Ok(json!({})), present()], false, 3),
            (vec![present(), Err(ServerError::Timeout)], false, 2),
            (
                vec![
                    present(),
                    Err(ServerError::Rpc {
                        code: -32600,
                        message: "child fork still needs this conversation".into(),
                    }),
                ],
                false,
                2,
            ),
        ] {
            let mut rpc = FakeCodex::new(replies);
            assert_eq!(exact_codex_delete(&mut rpc, ROOT).await.is_ok(), gone);
            assert_eq!(rpc.requests.len(), requests);
            assert!(rpc.replies.is_empty());
        }
    }

    #[tokio::test]
    async fn exact_opencode_deletion_verifies_get_and_preserves_a_refusal() {
        const ID: &str = "ses_root";
        let present = || (Method::GET, ID, StatusCode::OK, Some(json!({"id": ID})));
        let missing = || (Method::GET, ID, StatusCode::NOT_FOUND, None);
        let delete = |value| (Method::DELETE, ID, StatusCode::OK, Some(json!(value)));
        for (replies, gone) in [
            (vec![missing()], true),
            (vec![present(), delete(true), missing()], true),
            (vec![present(), delete(true), present()], false),
            (vec![present(), delete(false)], false),
        ] {
            let rpc = FakeOpencode(std::sync::Mutex::new(replies.into()));
            assert_eq!(exact_opencode_delete(&rpc, ID).await.is_ok(), gone);
            assert!(rpc.0.lock().unwrap().is_empty());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn deletion_pass_does_not_restart_a_timed_out_provider_or_skip_healthy_work() {
        use std::sync::Mutex;
        #[derive(Default)]
        struct Stub(Arc<Mutex<Vec<Provider>>>);
        impl DeletePass for Stub {
            async fn delete(
                &mut self,
                _: &Arc<ProviderHomes>,
                _: &Key,
                provider: &mut Provider,
            ) -> Result<(), ProviderError> {
                self.0.lock().unwrap().push(*provider);
                match provider {
                    Provider::Codex => std::future::pending().await,
                    Provider::Opencode => Ok(()),
                    Provider::Claude => {
                        panic!("a legacy UUID cannot be resolved after Codex timed out")
                    }
                }
            }
            async fn stop(&mut self, _: Provider) {}
        }
        let temp = tempfile::tempdir().unwrap();
        let homes = Arc::new(fixture_home(temp.path()).0);
        let make = |provider, id: &str| Entry {
            key: Key {
                provider,
                id: id.into(),
            },
            folder: None,
            resumable: false,
            replaces: None,
            found: false,
        };
        let opencode = make(Some(Provider::Opencode), "ses_root");
        let stub = Stub::default();
        let attempts = stub.0.clone();
        let result = run_delete_pass(
            vec![
                make(Some(Provider::Codex), ROOT),
                make(Some(Provider::Codex), CHILD),
                opencode.clone(),
                make(None, CHILD),
            ],
            &homes,
            stub,
        )
        .await;
        assert_eq!(
            *attempts.lock().unwrap(),
            [Provider::Codex, Provider::Opencode]
        );
        assert_eq!(result, BTreeSet::from([opencode.key]));
    }

    #[tokio::test(start_paused = true)]
    async fn exact_deletion_timeout_is_not_a_completed_key_and_next_pass_can_retry() {
        assert!(matches!(
            deadline_result(
                tokio::time::Instant::now() + DELETE_ITEM_TIMEOUT,
                std::future::pending::<Result<(), ProviderError>>()
            )
            .await,
            Err(ProviderError::Server(ServerError::Timeout))
        ));
        let mut rpc = FakeCodex::new([
            Ok(json!({"thread": {"id": ROOT}})),
            Ok(json!({})),
            Err(ServerError::Rpc {
                code: -32600,
                message: format!("no rollout found for thread id {ROOT}"),
            }),
        ]);
        assert!(exact_codex_delete(&mut rpc, ROOT).await.is_ok());
    }

    #[tokio::test]
    async fn opencode_archive_pages_include_cursor_ties_and_reject_no_progress() {
        let row = |id: &str| OpencodeRow {
            id: id.into(),
            directory: "/saved".into(),
            parent: None,
            time: OpencodeTime { created: 1 },
        };
        for incomplete in [false, true] {
            let mut requests = Vec::new();
            let inventory = read_opencode_inventory(3, |route| {
                let read = match requests.len() {
                    0 => (vec![row("ses_a"), row("ses_b"), row("ses_c")], Some(50)),
                    1 if incomplete => (vec![row("ses_a"), row("ses_b"), row("ses_c")], Some(50)),
                    1 => (vec![row("ses_b"), row("ses_c"), row("ses_d")], Some(49)),
                    2 => (vec![row("ses_d"), row("ses_e")], None),
                    _ => panic!("unexpected page"),
                };
                requests.push(route);
                std::future::ready(Ok(read))
            })
            .await;
            assert!(requests
                .iter()
                .all(|route| route.contains("archived=true&limit=3")));
            assert!(requests[1].ends_with("&cursor=51"));
            if incomplete {
                assert!(matches!(inventory, Err(ProviderError::Incomplete)));
                assert_eq!(requests.len(), 2);
            } else {
                assert!(requests[2].ends_with("&cursor=50"));
                assert_eq!(
                    inventory
                        .unwrap()
                        .values()
                        .map(|row| row.id.as_str())
                        .collect::<Vec<_>>(),
                    ["ses_a", "ses_b", "ses_c", "ses_d", "ses_e"],
                );
            }
        }
    }

    #[test]
    fn exact_claude_deletes_all_copies_and_auxiliary_files_but_not_other_ids() {
        let temp = tempfile::tempdir().unwrap();
        let (homes, _) = fixture_home(temp.path());
        for project in ["project-a", "project-b"] {
            let root = homes.claude_config.join("projects").join(project);
            std::fs::create_dir_all(root.join(ROOT).join("subagents")).unwrap();
            std::fs::write(root.join(ROOT).join("subagents/own.jsonl"), b"fixture").unwrap();
            std::fs::write(root.join(format!("{ROOT}.jsonl")), b"fixture").unwrap();
            std::fs::write(root.join(format!("{CHILD}.jsonl")), b"other conversation").unwrap();
        }
        for store in CLAUDE_AUX_DIRS {
            std::fs::create_dir_all(homes.claude_config.join(store).join(ROOT)).unwrap();
        }
        assert!(visit_claude_exact(&homes, ROOT, false).unwrap());
        assert!(visit_claude_exact(&homes, ROOT, true).unwrap());
        assert!(!visit_claude_exact(&homes, ROOT, false).unwrap());
        assert!(!visit_claude_exact(&homes, ROOT, true).unwrap());
        assert!(visit_claude_exact(&homes, CHILD, false).unwrap());
    }

    #[tokio::test]
    async fn opencode_true_does_not_count_as_deleted_while_get_still_finds_it() {
        let dir = tempfile::tempdir().unwrap();
        let (records, removal) = queued_deletion(dir.path(), Some(Provider::Opencode), "ses_root");
        let value = json!({"id":"ses_root"});
        let rpc = FakeOpencode(std::sync::Mutex::new(VecDeque::from([
            (Method::GET, "ses_root", StatusCode::OK, Some(value.clone())),
            (
                Method::DELETE,
                "ses_root",
                StatusCode::OK,
                Some(json!(true)),
            ),
            (Method::GET, "ses_root", StatusCode::OK, Some(value)),
        ])));
        let diffs = dir.path().join("opencode/storage/session_diff");
        fs::create_dir_all(&diffs).unwrap();
        let diff = diffs.join("ses_root.json");
        fs::write(&diff, "[]").unwrap();
        assert!(matches!(
            opencode_delete(
                &rpc,
                &TrashFiles::start().unwrap(),
                dir.path(),
                &records,
                removal,
                Path::new("/repos"),
                "ses_root",
                Vec::new()
            )
            .await,
            Err(ProviderError::NotDeleted)
        ));
        assert!(diff.exists());
    }

    #[tokio::test]
    async fn opencode_orphan_tree_and_diffs_are_removed_but_a_fork_stays() {
        let dir = tempfile::tempdir().unwrap();
        let (records, removal) = queued_deletion(dir.path(), Some(Provider::Opencode), "ses_root");
        let present = (
            Method::GET,
            "ses_child",
            StatusCode::OK,
            Some(json!({"id":"ses_child"})),
        );
        let rpc = FakeOpencode(std::sync::Mutex::new(VecDeque::from([
            (Method::GET, "ses_root", StatusCode::NOT_FOUND, None),
            present,
            (
                Method::DELETE,
                "ses_child",
                StatusCode::OK,
                Some(json!(true)),
            ),
            (Method::GET, "ses_child", StatusCode::NOT_FOUND, None),
            (Method::GET, "ses_grand", StatusCode::NOT_FOUND, None),
        ])));
        let list = opencode_snapshot(serde_json::from_value(json!([
            {"id":"ses_child","directory":"relative","parentID":"ses_root","time":{"created":2000}},
            {"id":"ses_grand","directory":"/repos/worktrees/r/41","parentID":"ses_child","time":{"created":3000}},
            {"id":"ses_fork","directory":"/repos/worktrees/r/41","time":{"created":5000}},
        ])).unwrap()).unwrap();
        let diffs = dir.path().join("opencode/storage/session_diff");
        fs::create_dir_all(&diffs).unwrap();
        for id in ["ses_root", "ses_child", "ses_grand", "ses_fork"] {
            fs::write(diffs.join(format!("{id}.json")), "[]").unwrap();
        }
        let linked = opencode_descendants(&list, "ses_root").unwrap();
        assert_eq!(
            opencode_delete(
                &rpc,
                &TrashFiles::start().unwrap(),
                dir.path(),
                &records,
                removal,
                Path::new("/repos"),
                "ses_root",
                linked
            )
            .await
            .unwrap(),
            Deletion::Gone
        );
        assert_eq!(
            fs::read_dir(diffs)
                .unwrap()
                .map(|entry| entry.unwrap().file_name())
                .collect::<Vec<_>>(),
            ["ses_fork.json"]
        );
    }

    #[test]
    fn claude_ignores_nonfiles_and_oversized_rows_and_deletes_all_copies_but_not_foreign_subagents()
    {
        let dir = tempfile::tempdir().unwrap();
        let (homes, env) = fixture_home(dir.path());
        let installed = std::process::Command::new("claude")
            .arg("--version")
            .current_dir(dir.path())
            .env_clear()
            .envs(env)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
        match installed {
            Ok(status) => assert!(status.success()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => panic!("could not run isolated Claude version check: {error}"),
        }
        use std::{
            io::{Seek, SeekFrom, Write},
            os::unix::fs::symlink,
        };

        const AUX_ONLY: &str = "44444444-4444-4444-8444-444444444444";
        let projects = homes.claude_config.join("projects");
        let a = projects.join("a");
        let b = projects.join("b");
        let session = a.join(ROOT);
        let subagents = session.join("subagents");
        let symlink_project = projects.join("symlink");
        let hardlink_project = projects.join("hardlink");
        for folder in [
            session.join("tool-results/nested"),
            subagents.join("model-calls/nested"),
            b.join(ROOT),
            symlink_project.join(ROOT),
            hardlink_project.join(ROOT),
        ] {
            fs::create_dir_all(folder).unwrap();
        }
        let transcript = |session, cwd| {
            format!(
                "{}\n",
                json!({
                    "sessionId":session, "cwd":cwd, "timestamp":"2026-01-02T03:04:05.001Z",
                })
            )
        };
        let copied = transcript(CHILD, "/repos/agents/42/scratch");
        let own = transcript(ROOT, "/repos/worktrees/b/41");
        let name = format!("{ROOT}.jsonl");
        fs::write(
            a.join(&name),
            format!("{copied}{own}\0\0\n{own}{{\"cut-off"),
        )
        .unwrap();
        // Every transcript at the exact ID path is owned by that ID, even
        // when all its readable rows are copied history.
        fs::write(b.join(&name), &copied).unwrap();
        fs::write(b.join(ROOT).join("precompact.json"), b"owned").unwrap();
        fs::write(b.join(format!("{CHILD}.jsonl")), &copied).unwrap();
        fs::write(
            subagents.join("agent-owned.jsonl"),
            format!("{own}\0\0\n{{\"cut"),
        )
        .unwrap();
        fs::write(subagents.join("agent-owned.meta.json"), b"damaged metadata").unwrap();
        fs::write(
            subagents.join("agent-foreign.jsonl"),
            format!("\0\0\n{copied}"),
        )
        .unwrap();
        fs::write(
            subagents.join("agent-foreign.meta.json"),
            b"foreign metadata",
        )
        .unwrap();
        fs::write(session.join("tool-results/nested/output"), b"output").unwrap();
        fs::write(subagents.join("model-calls/nested/request"), b"request").unwrap();
        fs::write(session.join("precompact.json"), b"compaction logs").unwrap();
        let outside = dir.path().join("outside");
        fs::create_dir(&outside).unwrap();
        let outside_file = outside.join("keep");
        fs::write(&outside_file, b"outside").unwrap();
        symlink(&outside, session.join("tool-results/outside")).unwrap();
        symlink(&outside, b.join(ROOT).join("outside")).unwrap();
        symlink(&a, projects.join("alias")).unwrap();
        symlink(&outside_file, symlink_project.join(&name)).unwrap();
        fs::hard_link(&outside_file, hardlink_project.join(&name)).unwrap();
        let overlong = b.join(format!("{GRANDCHILD}.jsonl"));
        let mut file = fs::File::create(&overlong).unwrap();
        file.set_len(MAX_CLAUDE_ROW_BYTES as u64 + 1).unwrap();
        file.seek(SeekFrom::End(0)).unwrap();
        write!(
            file,
            "\n{}",
            transcript(GRANDCHILD, "/repos/worktrees/b/41")
        )
        .unwrap();

        // A readable foreign row after an oversized row protects its pair.
        let mut file = fs::File::create(subagents.join("agent-oversized.jsonl")).unwrap();
        file.set_len(MAX_CLAUDE_ROW_BYTES as u64 + 1).unwrap();
        file.seek(SeekFrom::End(0)).unwrap();
        write!(file, "\n{copied}").unwrap();
        fs::write(subagents.join("agent-oversized.meta.json"), b"paired").unwrap();
        for store in CLAUDE_AUX_DIRS {
            for id in [ROOT, CHILD, AUX_ONLY] {
                let folder = homes.claude_config.join(store).join(id).join("nested");
                fs::create_dir_all(&folder).unwrap();
                fs::write(folder.join("content"), b"data").unwrap();
            }
        }

        let list = ClaudeInventory::open(&homes).unwrap();
        assert_eq!(list.inventory.values().count(), 3);
        assert!(list.inventory.sessions[ROOT].cwd.is_none());
        assert_eq!(
            list.inventory.sessions[GRANDCHILD].cwd.as_deref(),
            Some(Path::new("/repos/worktrees/b/41"))
        );
        let (records, removal) = queued_deletion(dir.path(), Some(Provider::Claude), ROOT);
        records
            .settle_searches(
                Path::new("/repos"),
                &list.inventory,
                &BTreeSet::from([removal]),
            )
            .unwrap();
        assert!(records
            .removal(removal)
            .unwrap()
            .unwrap()
            .conversations
            .contains_key(GRANDCHILD));

        // Stop after associated data has been removed, while the transcripts
        // still allow a new inventory to locate the conversation.
        assert!(list
            .delete_files(ROOT, || Err(io::Error::other("interrupted")))
            .is_err());
        assert!(a.join(&name).exists() && b.join(&name).exists());
        assert!(!b.join(ROOT).exists());
        assert!(!session.join("tool-results").exists());
        assert!(!session.join("precompact.json").exists());
        assert!(!subagents.join("model-calls").exists());
        assert!(!symlink_project.join(ROOT).exists());
        assert!(!hardlink_project.join(ROOT).exists());
        for store in CLAUDE_AUX_DIRS {
            assert!(!homes.claude_config.join(store).join(ROOT).exists());
        }
        let reopened = ClaudeInventory::open(&homes).unwrap();
        assert!(reopened.inventory.sessions.contains_key(ROOT));
        assert_eq!(
            reopened
                .delete(&records, removal, Path::new("/repos"), ROOT)
                .unwrap(),
            Deletion::Gone
        );

        assert!(!a.join(&name).exists() && !b.join(&name).exists());
        assert!(b.join(format!("{CHILD}.jsonl")).exists());
        assert!(fs::symlink_metadata(symlink_project.join(&name))
            .unwrap()
            .is_symlink());
        assert!(hardlink_project.join(&name).is_file());
        assert_eq!(fs::read(outside_file).unwrap(), b"outside");
        assert!(
            !subagents.join("agent-owned.jsonl").exists()
                && !subagents.join("agent-owned.meta.json").exists()
        );
        assert!(
            subagents.join("agent-foreign.jsonl").exists()
                && subagents.join("agent-foreign.meta.json").exists()
        );
        assert!(
            subagents.join("agent-oversized.jsonl").exists()
                && subagents.join("agent-oversized.meta.json").exists()
        );
        assert!(a.is_dir() && b.is_dir());

        assert!(reopened.contains(AUX_ONLY).unwrap());
        assert!(!reopened.inventory.sessions.contains_key(AUX_ONLY));
        records
            .update_removal(removal, None, |record| {
                record
                    .conversations
                    .insert(AUX_ONLY.into(), Some(Provider::Claude));
                Ok(())
            })
            .unwrap();
        assert_eq!(
            reopened
                .delete(&records, removal, Path::new("/repos"), AUX_ONLY)
                .unwrap(),
            Deletion::Gone
        );
        assert!(!reopened.contains(AUX_ONLY).unwrap());
        for store in CLAUDE_AUX_DIRS {
            let root = homes.claude_config.join(store);
            assert!(!root.join(AUX_ONLY).exists());
            assert!(root.join(CHILD).join("nested/content").is_file());
        }
    }

    fn codex_fixture_rollout(
        homes: &ProviderHomes,
        id: &str,
        cwd: &str,
        parent: Option<&str>,
        archived: bool,
        compressed: bool,
        has_message: bool,
    ) -> PathBuf {
        let folder = if archived {
            "archived_sessions"
        } else {
            "sessions/2026/01/02"
        };
        let folder = homes.codex_home.join(folder);
        fs::create_dir_all(&folder).unwrap();
        let ts = "2026-01-02T03:04:05.001Z";
        let source = parent.map_or_else(
            || json!("cli"),
            |parent| json!({"subagent":{"thread_spawn":{"parent_thread_id":parent,"depth":1}}}),
        );
        let mut metadata = json!({
            "id":id, "session_id":id, "timestamp":ts, "cwd":cwd, "source":source,
            "model_provider":"openai", "originator":"codex", "cli_version":"0.180.0",
        });
        if let Some(parent) = parent {
            metadata["parent_thread_id"] = json!(parent);
        }
        let mut rows = vec![json!({"timestamp":ts,"type":"session_meta","payload":metadata})];
        if has_message {
            rows.push(json!({"timestamp":ts,"type":"response_item","payload":{
                "type":"message","role":"user","content":[{"type":"input_text","text":"Local fixture only"}],
            }}));
            rows.push(json!({"timestamp":ts,"type":"event_msg","payload":{
                "type":"user_message","message":"Local fixture only","kind":"plain",
            }}));
        }
        let text = rows
            .iter()
            .map(|row| format!("{row}\n"))
            .collect::<String>();
        let path = folder.join(format!("rollout-2026-01-02T03-04-05-{id}.jsonl"));
        if compressed {
            // A single raw block in a Zstandard frame; no compressor binary or
            // model call is needed to exercise Codex's compressed reader.
            let mut frame = vec![0x28, 0xb5, 0x2f, 0xfd, 0x60];
            frame.extend(((text.len() - 256) as u16).to_le_bytes());
            frame.extend(((text.len() as u32) << 3 | 1).to_le_bytes()[..3].iter());
            frame.extend(text.as_bytes());
            let path = path.with_extension("jsonl.zst");
            fs::write(&path, frame).unwrap();
            path
        } else {
            fs::write(&path, text).unwrap();
            path
        }
    }

    #[tokio::test]
    async fn installed_codex_reads_and_deletes_the_pinned_archive_with_discovered_links() {
        const HEADER_ONLY: &str = "44444444-4444-4444-8444-444444444444";
        let dir = tempfile::tempdir().unwrap();
        let (homes, mut env) = fixture_home(dir.path());
        let wrong = dir.path().join("wrong-codex-db");
        fs::write(
            homes.codex_home.join("config.toml"),
            format!("sqlite_home = {}\n", serde_json::to_string(&wrong).unwrap()),
        )
        .unwrap();
        env.retain(|(key, _)| key != "CODEX_SQLITE_HOME");
        env.push(("CODEX_SQLITE_HOME".into(), wrong.clone().into_os_string()));
        let initial =
            match CodexInventory::open_with(OsStr::new("codex"), &homes, env.clone()).await {
                Err(ProviderError::Server(error)) if error.binary_missing() => return,
                result => result.unwrap(),
            };
        initial.close().await;
        let db = fs::read_dir(&homes.codex_sqlite)
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .find(|path| {
                path.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with("state")
                    && path.extension() == Some(OsStr::new("sqlite"))
            })
            .unwrap();
        // Install raw edges before reopening/indexing. The runtime has no
        // access to this database; only the fixture creates these relations.
        let edges = std::process::Command::new("python3")
            .current_dir(dir.path()).env_clear().envs(env.clone())
            .arg("-c")
            .arg("import sqlite3,sys; db=sqlite3.connect(sys.argv[1]); db.executemany(\"insert into thread_spawn_edges values (?,?,'open')\", zip(sys.argv[2::2],sys.argv[3::2])); db.commit()")
            .arg(&db).args([ROOT, CHILD, CHILD, GRANDCHILD, ROOT, HEADER_ONLY]).status();
        let linked = match edges {
            Ok(status) => {
                assert!(status.success());
                true
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => false,
            Err(error) => panic!("could not install Codex test edges: {error}"),
        };
        let parent_path = codex_fixture_rollout(
            &homes,
            ROOT,
            "/repos/worktrees/r/41",
            None,
            true,
            true,
            true,
        );
        let child_path = codex_fixture_rollout(
            &homes,
            CHILD,
            "/repos/worktrees/r/42",
            linked.then_some(ROOT),
            false,
            false,
            true,
        );
        let grandchild_path = linked.then(|| {
            codex_fixture_rollout(
                &homes,
                GRANDCHILD,
                "/not-an-agent",
                Some(CHILD),
                true,
                false,
                true,
            )
        });
        let header_path = linked.then(|| {
            codex_fixture_rollout(
                &homes,
                HEADER_ONLY,
                "/repos/worktrees/r/42",
                Some(ROOT),
                false,
                false,
                false,
            )
        });
        let mut codex = CodexInventory::open_with(OsStr::new("codex"), &homes, env)
            .await
            .unwrap();
        assert!(codex.inventory.contains(ROOT));
        assert!(codex.inventory.contains(CHILD));
        assert!(codex_exists(&mut codex.server, ROOT).await.unwrap());
        assert!(!wrong.exists());
        let (records, removal) = queued_deletion(dir.path(), None, ROOT);
        let claude = Arc::new(ClaudeInventory::open(&homes).unwrap());
        let files = TrashFiles::start().unwrap();
        assert!(matches!(
            resolve_legacy_provider(&files, ROOT, Some(claude.clone()), None).await,
            Err(ProviderError::Incomplete)
        ));
        assert_eq!(
            resolve_legacy_provider(&files, ROOT, Some(claude), Some(&mut codex))
                .await
                .unwrap(),
            Some(Provider::Codex)
        );
        records
            .resolve_provider(removal, ROOT, Provider::Codex)
            .unwrap();
        if linked {
            assert_eq!(
                codex
                    .descendants(ROOT)
                    .await
                    .unwrap()
                    .into_iter()
                    .map(|row| row.id)
                    .collect::<Vec<_>>(),
                [CHILD, GRANDCHILD]
            );
            assert_eq!(
                codex
                    .delete(&files, &records, removal, Path::new("/repos"), ROOT)
                    .await
                    .unwrap(),
                Deletion::Deferred
            );
            assert!(parent_path.exists() && child_path.exists());
            let other = crate::types::AgentId::new("42");
            records
                .update_removal(
                    Uuid::new_v4(),
                    Some(super::super::RemovalRecord::new(&other)),
                    |record| {
                        record.schedule_search(4_000_000_000_999);
                        record
                            .conversations
                            .insert(CHILD.into(), Some(Provider::Codex));
                        Ok(())
                    },
                )
                .unwrap();
        }
        assert_eq!(
            codex
                .delete(&files, &records, removal, Path::new("/repos"), ROOT)
                .await
                .unwrap(),
            Deletion::Gone
        );
        assert!(!parent_path.exists());
        if linked {
            assert!(!child_path.exists());
            assert!(!grandchild_path.unwrap().exists());
            assert!(!header_path.unwrap().exists());
        } else {
            assert!(child_path.exists());
        }
        codex.close().await;
    }

    #[tokio::test]
    async fn installed_opencode_deletes_the_pinned_store_tree_and_diffs() {
        let dir = tempfile::tempdir().unwrap();
        let (homes, mut env) = fixture_home(dir.path());
        let wrong = dir.path().join("wrong-opencode.db");
        env.retain(|(key, _)| key != "OPENCODE_DB");
        env.push(("OPENCODE_DB".into(), wrong.clone().into_os_string()));
        let server =
            match OpencodeServer::start_with(OsStr::new("opencode"), &homes, env.clone()).await {
                Err(error) if error.binary_missing() => return,
                result => result.unwrap(),
            };
        let parent = server.create_session_fixture(None).await.unwrap();
        let child = server.create_session_fixture(Some(&parent)).await.unwrap();
        let grand = server.create_session_fixture(Some(&child)).await.unwrap();
        server.close().await;
        assert!(homes.opencode_db.exists());
        assert!(!wrong.exists());
        let (records, removal) = queued_deletion(dir.path(), None, &parent);
        let diffs = homes.opencode_data.join("opencode/storage/session_diff");
        fs::create_dir_all(&diffs).unwrap();
        for session in [&parent, &child, &grand] {
            fs::write(diffs.join(format!("{session}.json")), "[]").unwrap();
        }
        let server = OpencodeInventory::open_with(OsStr::new("opencode"), &homes, env)
            .await
            .unwrap();
        assert_eq!(server.descendants(&parent).unwrap().len(), 2);
        let mut providers = DeletionProviders {
            opencode: Some(server),
            ..Default::default()
        };
        assert_eq!(
            providers
                .delete_claim(
                    &TrashFiles::start().unwrap(),
                    &homes,
                    &records,
                    removal,
                    Path::new("/repos"),
                    &parent,
                )
                .await
                .unwrap(),
            Deletion::Gone
        );
        let provider = &providers.opencode.as_ref().unwrap().server;
        for id in [&parent, &child, &grand] {
            assert!(!opencode_exists(provider, id).await.unwrap());
            assert!(!diffs.join(format!("{id}.json")).exists());
        }
        let reloaded = ConversationRecords::new(
            PinnedRoot::admit(&dir.path().join("runtime"), false).unwrap(),
        );
        let record = reloaded.removal(removal).unwrap().unwrap();
        assert_eq!(
            record.conversations.get(&parent),
            Some(&Some(Provider::Opencode))
        );
        assert!(record.settled_conversations.contains(&parent));
        assert_eq!(
            reloaded
                .before_use(&crate::types::AgentId::new("42"), Provider::Claude, &parent)
                .await
                .unwrap_err()
                .kind(),
            io::ErrorKind::NotFound,
        );
        providers.close().await;
    }

    #[tokio::test]
    async fn missing_provider_command_is_not_an_empty_inventory() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing-command");
        let (homes, env) = fixture_home(dir.path());
        assert!(
            matches!(CodexInventory::open_with(missing.as_os_str(), &homes, env.clone()).await,
            Err(ProviderError::Server(error)) if error.binary_missing())
        );
        assert!(
            matches!(OpencodeInventory::open_with(missing.as_os_str(), &homes, env).await,
            Err(ProviderError::Server(error)) if error.binary_missing())
        );
    }

    #[tokio::test]
    async fn codex_lists_all_sources_and_archives_then_checks_every_ancestor_page() {
        let page = |data: Vec<Value>, cursor| Ok(json!({"data": data, "nextCursor": cursor}));
        let mut rpc = FakeCodex::new([
            page(
                vec![codex_row(ROOT, "/repos/worktrees/repo/41")],
                Some("next"),
            ),
            page(vec![codex_row(CHILD, "/repos/worktrees/repo/42")], None),
            page(vec![codex_row(GRANDCHILD, "/outside")], None),
            page(
                vec![codex_row(CHILD, "/repos/worktrees/repo/42")],
                Some("more-links"),
            ),
            Err(ServerError::Timeout),
        ]);
        let list = read_codex_inventory(&mut rpc, None).await.unwrap();
        assert_eq!(list.values().count(), 3);
        assert!(list.contains(GRANDCHILD));
        assert!(matches!(
            read_codex_inventory(&mut rpc, Some(ROOT)).await,
            Err(ProviderError::Server(ServerError::Timeout))
        ));
        for ((method, params), (archived, cursor, ancestor)) in rpc.requests.iter().zip([
            (false, None, None),
            (false, Some("next"), None),
            (true, None, None),
            (false, None, Some(ROOT)),
            (false, Some("more-links"), Some(ROOT)),
        ]) {
            assert_eq!(method, "thread/list");
            assert_eq!(params["archived"], json!(archived));
            assert_eq!(params["cursor"], json!(cursor));
            assert_eq!(
                params.get("ancestorThreadId").and_then(Value::as_str),
                ancestor
            );
            assert_eq!(params["modelProviders"], json!([]));
            assert_eq!(params["sourceKinds"], json!(CODEX_SOURCE_KINDS));
            assert!(!params.as_object().unwrap().contains_key("useStateDbOnly"));
        }
    }

    #[tokio::test]
    async fn codex_does_not_accept_wrong_store_or_ambiguous_pages() {
        let mut rpc = FakeCodex::new([Ok(json!({"config": {"sqlite_home": "/wrong"}}))]);
        assert!(matches!(
            verify_codex_store(&mut rpc, Path::new("/correct")).await,
            Err(ProviderError::CodexStore)
        ));
        for second in [
            json!({"data": [codex_row(CHILD, "/repos")], "nextCursor": "again"}),
            json!({"data": [codex_row(CHILD, "/repos")]}),
        ] {
            let mut rpc = FakeCodex::new([
                Ok(json!({"data": [codex_row(ROOT, "/repos")], "nextCursor": "again"})),
                Ok(second),
            ]);
            assert!(read_codex_inventory(&mut rpc, None).await.is_err());
        }
    }

    #[test]
    fn list_derives_opencode_descendants_even_if_the_parent_is_already_missing() {
        let list = opencode_snapshot(serde_json::from_value(json!([
            {"id":"ses_child","directory":"/outside","parentID":"ses_root","time":{"created":2000}},
            {"id":"ses_grand","directory":"/repos/worktrees/r/41","parentID":"ses_child","time":{"created":3000}},
            {"id":"ses_fork","directory":"/repos/worktrees/r/41","time":{"created":5000}},
        ])).unwrap()).unwrap();
        assert_eq!(
            opencode_descendants(&list, "ses_root")
                .unwrap()
                .into_iter()
                .map(|row| row.id)
                .collect::<Vec<_>>(),
            ["ses_child", "ses_grand"]
        );
    }

    #[test]
    fn claude_uses_the_first_row_with_the_sessions_actual_cwd() {
        let dir = tempfile::tempdir().unwrap();
        let project = PinnedRoot::admit(dir.path(), false).unwrap();
        let file = format!("{CHILD}.jsonl");
        let timestamp = "2026-01-02T03:04:05.001Z";
        let write =
            |cwd| serde_json::json!({"sessionId": CHILD, "cwd": cwd, "timestamp": timestamp});
        let rows = [
            json!({"sessionId": CHILD, "timestamp": timestamp}),
            json!({"sessionId": ROOT, "cwd": "/repos/agents/42/scratch"}),
            write("/repos/worktrees/a_b/41"),
            write("/repos/worktrees/a-b/42"),
        ];
        fs::write(
            dir.path().join(&file),
            rows.iter()
                .map(|row| format!("{row}\n"))
                .collect::<String>(),
        )
        .unwrap();
        let row =
            claude_conversation(project.open_regular(Path::new(&file)).unwrap(), CHILD).unwrap();
        assert_eq!(
            row.cwd.as_deref(),
            Some(Path::new("/repos/worktrees/a_b/41"))
        );
        assert_eq!(row.created_ms, Some(1_767_323_045_001));
    }
    #[tokio::test]
    async fn installed_codex_lists_and_verifies_exact_archive_deletion() {
        let dir = tempfile::tempdir().unwrap();
        let (homes, env) = fixture_home(dir.path());
        let path = homes.codex_home.join(format!(
            "archived_sessions/rollout-2026-01-02T03-04-05-{ROOT}.jsonl"
        ));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let ts = "2026-01-02T03:04:05.001Z";
        fs::write(
            &path,
            format!(
                "{}\n{}\n",
                json!({"timestamp":ts,"type":"session_meta","payload":{
                    "id":ROOT,"timestamp":ts,"cwd":"/repos/worktrees/store/41","source":"cli",
                    "model_provider":"openai","originator":"codex","cli_version":"0.180.0",
                }}),
                json!({"timestamp":ts,"type":"event_msg","payload":{
                    "type":"user_message","message":"fixture only","kind":"plain",
                }})
            ),
        )
        .unwrap();
        let mut server = match CodexServer::start_with(OsStr::new("codex"), &homes, env).await {
            Err(error) if error.binary_missing() => return,
            result => result.unwrap(),
        };
        verify_codex_store(&mut server, &homes.codex_sqlite)
            .await
            .unwrap();
        assert!(codex_exists(&mut server, ROOT).await.unwrap());
        assert_eq!(
            read_codex_inventory(&mut server, None)
                .await
                .unwrap()
                .sessions[ROOT]
                .cwd,
            Some("/repos/worktrees/store/41".into())
        );
        exact_codex_delete(&mut server, ROOT).await.unwrap();
        assert!(!path.exists());
        exact_codex_delete(&mut server, ROOT).await.unwrap();
        server.close().await;
    }

    #[tokio::test]
    async fn installed_opencode_lists_and_verifies_exact_session_and_diff_deletion() {
        let dir = tempfile::tempdir().unwrap();
        let (homes, env) = fixture_home(dir.path());
        let server = match OpencodeServer::start_with(OsStr::new("opencode"), &homes, env).await {
            Err(error) if error.binary_missing() => return,
            result => result.unwrap(),
        };
        let id = server.create_session_fixture(None).await.unwrap();
        let diff = homes
            .opencode_data
            .join(format!("opencode/storage/session_diff/{id}.json"));
        fs::create_dir_all(diff.parent().unwrap()).unwrap();
        fs::write(&diff, b"[]").unwrap();
        assert!(
            read_opencode_inventory(OPENCODE_PAGE_SIZE, |route| opencode_list_page(
                &server, route
            ))
            .await
            .unwrap()
            .contains(&id)
        );
        exact_opencode_delete(&server, &id).await.unwrap();
        delete_opencode_diffs(&homes.opencode_data, &id, Vec::new()).unwrap();
        assert!(!diff.exists());
        exact_opencode_delete(&server, &id).await.unwrap();
        server.close().await;
    }
}
