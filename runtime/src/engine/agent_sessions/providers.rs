use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsStr,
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

use super::{
    invalid,
    list::{Entry, Key},
    valid_name, Provider,
};
use crate::{
    adapter::provider_server::{CodexServer, OpencodeServer, ServerError},
    agent_env::{agent_base_env, ProviderHomes},
    blocking::BlockingExecutor,
    safe_remove::PinnedRoot,
};

const LIST_TIMEOUT: Duration = Duration::from_secs(180);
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
        self.rpc(method, params).await
    }
}

const DELETE_ITEM_TIMEOUT: Duration = Duration::from_secs(45);
const DELETE_PASS_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const DELETE_SERVER_CLOSE_BUDGET: Duration = Duration::from_secs(4);

type Inventory = BTreeMap<String, Option<PathBuf>>;
type ConversationLocation = (Provider, String, PathBuf);

async fn read_codex_inventory(rpc: &mut impl CodexRpc) -> Result<Inventory, ProviderError> {
    let mut rows = Inventory::new();
    for archived in [false, true] {
        let mut cursor: Option<String> = None;
        let mut seen = BTreeSet::new();
        loop {
            let response = rpc
                .call(
                    "thread/list",
                    json!({
                        "archived": archived, "cursor": cursor, "limit": CODEX_PAGE_SIZE,
                        "modelProviders": [], "sourceKinds": CODEX_SOURCE_KINDS,
                    }),
                )
                .await?;
            for row in response["data"]
                .as_array()
                .ok_or(ServerError::InvalidResponse)?
            {
                let id = row["id"]
                    .as_str()
                    .filter(|id| codex_uuid(id))
                    .ok_or(ServerError::InvalidResponse)?;
                let cwd = row["cwd"]
                    .as_str()
                    .map(PathBuf::from)
                    .ok_or(ServerError::InvalidResponse)?;
                rows.insert(id.to_owned(), cwd.is_absolute().then_some(cwd));
            }
            match response.get("nextCursor") {
                Some(Value::Null) => break,
                Some(Value::String(next)) if !next.is_empty() && seen.insert(next.clone()) => {
                    cursor = Some(next.clone())
                }
                _ => return Err(ServerError::InvalidResponse.into()),
            }
        }
    }
    Ok(rows)
}

#[derive(Deserialize)]
struct OpencodeRow {
    id: String,
    directory: PathBuf,
}

fn list_claude(homes: &ProviderHomes) -> io::Result<Inventory> {
    let mut rows = Inventory::new();
    let Some(config) = optional(PinnedRoot::admit(&homes.claude_config, false))? else {
        return Ok(rows);
    };
    visit_projects(&config, |project| {
        for entry in fs::read_dir(project.descriptor_path())? {
            let name = entry?.file_name();
            if let Some(id) = name
                .to_str()
                .and_then(|name| name.strip_suffix(".jsonl"))
                .filter(|id| codex_uuid(id))
            {
                if let Some(file) = open_claude_file(project, &name)? {
                    let cwd = claude_conversation_cwd(file, id)?;
                    rows.entry(id.to_owned())
                        .and_modify(|prior| {
                            if *prior != cwd {
                                *prior = None
                            }
                        })
                        .or_insert(cwd);
                }
            }
        }
        Ok(())
    })?;
    Ok(rows)
}

pub(in crate::engine) async fn list_conversations(
    provider: Provider,
    homes: ProviderHomes,
    files: BlockingExecutor,
) -> Result<Vec<ConversationLocation>, ProviderError> {
    let mut active = ExactServers::default();
    let inventory = deadline_result(tokio::time::Instant::now() + LIST_TIMEOUT, async {
        match provider {
            Provider::Claude => Ok(files
                .run(move || list_claude(&homes))
                .await
                .map_err(io::Error::other)??),
            Provider::Codex => read_codex_inventory(active.codex(&homes).await?).await,
            Provider::Opencode => {
                let server = active.opencode(&homes).await?;
                read_opencode_inventory(OPENCODE_PAGE_SIZE, |route| {
                    opencode_list_page(server, route)
                })
                .await
            }
        }
    })
    .await;
    active.stop(provider).await;
    let rows = inventory?;
    Ok(rows
        .into_iter()
        .filter_map(|(id, cwd)| Some((provider, id, cwd?)))
        .collect())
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

async fn opencode_list_page(
    server: &OpencodeServer,
    route: String,
) -> Result<(Vec<OpencodeRow>, Option<i64>), ProviderError> {
    let mut response = server.request(Method::GET, &route).await?;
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
) -> Result<Inventory, ProviderError>
where
    F: Future<Output = Result<(Vec<OpencodeRow>, Option<i64>), ProviderError>>,
{
    let mut rows = Inventory::new();
    let mut upper: Option<i64> = None;
    loop {
        let mut route = format!("/experimental/session?archived=true&limit={page_size}");
        if let Some(cursor) = upper {
            route.push_str(&format!("&cursor={cursor}"));
        }
        let (page, next) = fetch(route).await?;
        let prior_len = rows.len();
        for row in page {
            if !opencode_id(&row.id) {
                return Err(ServerError::InvalidResponse.into());
            }
            rows.insert(row.id, row.directory.is_absolute().then_some(row.directory));
        }
        let Some(next) = next else { break };
        // The API cursor is an exclusive timestamp, not an id. Overlap the
        // boundary millisecond so a page cannot silently skip tied rows.
        let overlap = next.checked_add(1).ok_or(ServerError::InvalidResponse)?;
        if rows.len() == prior_len || upper.is_some_and(|prior| overlap > prior) {
            return Err(ProviderError::Incomplete);
        }
        upper = Some(overlap);
    }
    Ok(rows)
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

pub(in crate::engine) fn claude_conversation_cwd(
    file: fs::File,
    id: &str,
) -> io::Result<Option<PathBuf>> {
    let mut reader = BufReader::new(file);
    let mut bytes = Vec::new();
    loop {
        match read_claude_row(&mut reader, &mut bytes)? {
            ClaudeRow::Data => {}
            ClaudeRow::Oversized => continue,
            ClaudeRow::Eof => return Ok(None),
        }
        let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        if value["sessionId"].as_str() == Some(id) {
            if let Some(cwd) = value["cwd"]
                .as_str()
                .map(PathBuf::from)
                .filter(|p| p.is_absolute())
            {
                return Ok(Some(cwd));
            }
        }
    }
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

fn optional<T>(value: io::Result<T>) -> io::Result<Option<T>> {
    match value {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn visit_projects(
    config: &PinnedRoot,
    mut visit: impl FnMut(&PinnedRoot) -> io::Result<()>,
) -> io::Result<()> {
    let Some(projects) = optional(config.child(Path::new("projects"), false))? else {
        return Ok(());
    };
    for entry in fs::read_dir(projects.descriptor_path())? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            if let Some(project) = optional(projects.child(Path::new(&entry.file_name()), false))? {
                visit(&project)?;
            }
        }
    }
    Ok(())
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
        let response = self.request(method, &format!("/session/{id}")).await?;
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

fn delete_opencode_diff(data_home: &Path, id: &str) -> io::Result<()> {
    let Some(root) = optional(PinnedRoot::admit(data_home, false))? else {
        return Ok(());
    };
    let Some(diffs) = optional(root.child(Path::new("opencode/storage/session_diff"), false))?
    else {
        return Ok(());
    };
    let path = PathBuf::from(format!("{id}.json"));
    if let Some(file) = optional(diffs.open_regular(&path))? {
        remove_known_file(&diffs, &path, &file)?;
    }
    Ok(())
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
        transcript: Option<&OsStr>,
        delete: bool,
    ) -> io::Result<bool> {
        let session = optional(root.child(id, false))?;
        let file = match transcript {
            Some(name) => open_claude_file(root, name)?,
            None => None,
        };
        let present = session.is_some() || file.is_some();
        if delete {
            if let Some(session) = session {
                remove_claude_dir(root, id, &session)?;
            }
            if let (Some(name), Some(file)) = (transcript, file) {
                remove_known_file(root, Path::new(name), &file)?;
            }
        }
        Ok(present)
    }

    let Some(config) = optional(PinnedRoot::admit(&homes.claude_config, false))? else {
        return Ok(false);
    };
    let name = Path::new(id);
    let mut present = false;
    for store in CLAUDE_AUX_DIRS {
        if let Some(parent) = optional(config.child(Path::new(store), false))? {
            present |= visit(&parent, name, None, delete)?;
        }
    }
    let transcript = format!("{id}.jsonl");
    visit_projects(&config, |project| {
        present |= visit(project, name, Some(OsStr::new(&transcript)), delete)?;
        Ok(())
    })?;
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

    async fn delete(
        &mut self,
        homes: &Arc<ProviderHomes>,
        key: &Key,
        provider: &mut Provider,
    ) -> Result<(), ProviderError> {
        static FILES: std::sync::LazyLock<BlockingExecutor> =
            std::sync::LazyLock::new(|| BlockingExecutor::named("provider deletion", 1));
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
                    .run(move || delete_opencode_diff(&homes.opencode_data, &id))
                    .await
                    .map_err(io::Error::other)??;
            }
            _ => return Err(invalid("invalid conversation ID for provider").into()),
        }
        Ok(())
    }
}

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
    use std::{collections::VecDeque, ffi::OsString};

    const ROOT: &str = "11111111-1111-4111-8111-111111111111";
    const CHILD: &str = "22222222-2222-4222-8222-222222222222";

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

    type OpencodeReply = (Method, &'static str, StatusCode, Option<Value>);
    struct FakeOpencode(std::sync::Mutex<VecDeque<OpencodeReply>>);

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
        };
        for incomplete in [false, true] {
            let mut requests = Vec::new();
            let inventory = read_opencode_inventory(4, |route| {
                let read = match requests.len() {
                    0 => (
                        vec![row("ses_a"), row("ses_b"), row("ses_c"), row("ses_d")],
                        Some(50),
                    ),
                    1 if incomplete => (
                        vec![row("ses_a"), row("ses_b"), row("ses_c"), row("ses_d")],
                        Some(50),
                    ),
                    1 => (
                        vec![row("ses_c"), row("ses_d"), row("ses_e"), row("ses_f")],
                        Some(49),
                    ),
                    2 => (vec![row("ses_f"), row("ses_g")], None),
                    _ => panic!("unexpected page"),
                };
                requests.push(route);
                std::future::ready(Ok(read))
            })
            .await;
            assert!(requests
                .iter()
                .all(|route| route.contains("archived=true&limit=4")));
            assert!(requests[1].ends_with("&cursor=51"));
            if incomplete {
                assert!(matches!(inventory, Err(ProviderError::Incomplete)));
                assert_eq!(requests.len(), 2);
            } else {
                assert!(requests[2].ends_with("&cursor=50"));
                assert_eq!(
                    inventory
                        .unwrap()
                        .keys()
                        .map(String::as_str)
                        .collect::<Vec<_>>(),
                    ["ses_a", "ses_b", "ses_c", "ses_d", "ses_e", "ses_f", "ses_g"],
                );
            }
        }
    }

    #[test]
    fn exact_claude_deletes_all_copies_and_auxiliary_files_but_not_other_ids() {
        use std::os::unix::fs::symlink;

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
        let outside = temp.path().join("outside");
        fs::write(&outside, b"outside").unwrap();
        let projects = homes.claude_config.join("projects");
        let linked = ["symlink", "hardlink"].map(|project| {
            let dir = projects.join(project);
            fs::create_dir_all(dir.join(ROOT)).unwrap();
            dir.join(format!("{ROOT}.jsonl"))
        });
        symlink(&outside, &linked[0]).unwrap();
        fs::hard_link(&outside, &linked[1]).unwrap();

        assert!(visit_claude_exact(&homes, ROOT, false).unwrap());
        assert!(visit_claude_exact(&homes, ROOT, true).unwrap());
        assert!(!visit_claude_exact(&homes, ROOT, false).unwrap());
        assert!(!visit_claude_exact(&homes, ROOT, true).unwrap());
        assert!(visit_claude_exact(&homes, CHILD, false).unwrap());
        assert!(linked[0].symlink_metadata().unwrap().is_symlink());
        assert!(linked[1].is_file());
        assert_eq!(fs::read(outside).unwrap(), b"outside");
    }

    #[test]
    fn claude_inventory_skips_nonfiles_oversized_rows_and_copied_history() {
        use std::io::{Seek, SeekFrom, Write};
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let (homes, _) = fixture_home(dir.path());
        let project = homes.claude_config.join("projects/agent");
        fs::create_dir_all(&project).unwrap();
        let path = project.join(format!("{ROOT}.jsonl"));
        let mut file = fs::File::create(&path).unwrap();
        file.set_len(MAX_CLAUDE_ROW_BYTES as u64 + 1).unwrap();
        file.seek(SeekFrom::End(0)).unwrap();
        writeln!(file).unwrap();
        for row in [
            json!({"sessionId": ROOT}),
            json!({"sessionId": CHILD, "cwd": "/repos/agents/42/scratch"}),
            json!({"sessionId": ROOT, "cwd": "/repos/worktrees/a_b/41"}),
            json!({"sessionId": ROOT, "cwd": "/repos/worktrees/a-b/42"}),
        ] {
            writeln!(file, "{row}").unwrap();
        }
        symlink(path, project.join(format!("{CHILD}.jsonl"))).unwrap();
        assert_eq!(
            list_claude(&homes).unwrap(),
            Inventory::from([(ROOT.into(), Some("/repos/worktrees/a_b/41".into()))]),
        );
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
            deadline_result(
                tokio::time::Instant::now() + LIST_TIMEOUT,
                read_codex_inventory(&mut NoAnswer),
            )
            .await,
            Err(ProviderError::Server(ServerError::Timeout))
        ));
    }

    #[tokio::test]
    async fn missing_provider_command_is_a_start_error() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing-command");
        let (homes, env) = fixture_home(dir.path());
        assert!(matches!(
            CodexServer::start_with(missing.as_os_str(), &homes, env.clone()).await,
            Err(error) if error.binary_missing()
        ));
        assert!(matches!(
            OpencodeServer::start_with(missing.as_os_str(), &homes, env).await,
            Err(error) if error.binary_missing()
        ));
    }

    #[tokio::test]
    async fn codex_exhausts_all_pages_and_archives_before_returning_anything() {
        let mut fake = FakeCodex::new([
            Ok(json!({"data":[codex_row(ROOT, "/one")],"nextCursor":"page2"})),
            Ok(json!({"data":[],"nextCursor":null})),
            Ok(
                json!({"data":[codex_row(ROOT, "/one"), codex_row(CHILD, "relative")],"nextCursor":null}),
            ),
        ]);
        assert_eq!(
            read_codex_inventory(&mut fake).await.unwrap(),
            Inventory::from([(ROOT.into(), Some("/one".into())), (CHILD.into(), None)]),
        );
        assert_eq!(fake.requests[0].1["archived"], false);
        assert_eq!(fake.requests[1].1["cursor"], "page2");
        assert_eq!(fake.requests[2].1["archived"], true);
        for (_, params) in fake.requests {
            assert_eq!(params["sourceKinds"], json!(CODEX_SOURCE_KINDS));
            assert_eq!(params["modelProviders"], json!([]));
            assert!(params.get("useStateDbOnly").is_none());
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
            json!({"data": [], "nextCursor": "again"}),
            json!({"data": []}),
        ] {
            let mut rpc =
                FakeCodex::new([Ok(json!({"data": [], "nextCursor": "again"})), Ok(second)]);
            assert!(read_codex_inventory(&mut rpc).await.is_err());
        }
    }

    fn archived_codex_rollout(homes: &ProviderHomes) -> PathBuf {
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
        path
    }

    #[tokio::test]
    async fn installed_codex_lists_and_verifies_exact_archive_deletion() {
        let dir = tempfile::tempdir().unwrap();
        let (homes, env) = fixture_home(dir.path());
        let path = archived_codex_rollout(&homes);
        let mut server = match CodexServer::start_with(OsStr::new("codex"), &homes, env).await {
            Err(error) if error.binary_missing() => return,
            result => result.unwrap(),
        };
        verify_codex_store(&mut server, &homes.codex_sqlite)
            .await
            .unwrap();
        assert!(codex_exists(&mut server, ROOT).await.unwrap());
        assert_eq!(
            read_codex_inventory(&mut server).await.unwrap()[ROOT],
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
            .contains_key(&id)
        );
        exact_opencode_delete(&server, &id).await.unwrap();
        delete_opencode_diff(&homes.opencode_data, &id).unwrap();
        assert!(!diff.exists());
        exact_opencode_delete(&server, &id).await.unwrap();
        server.close().await;
    }

    #[tokio::test]
    async fn installed_providers_settle_one_real_agent_trash_pass() {
        use crate::{
            engine::RuntimeEngine,
            types::{AgentId, Command},
        };
        use std::{sync::Mutex, time::Duration};

        let dir = tempfile::tempdir().unwrap();
        let (homes, env) = fixture_home(dir.path());
        let codex_rollout = archived_codex_rollout(&homes);
        let mut codex =
            match CodexServer::start_with(OsStr::new("codex"), &homes, env.clone()).await {
                Err(error) if error.binary_missing() => {
                    eprintln!("skipping installed provider test: Codex not found");
                    return;
                }
                result => result.unwrap(),
            };
        verify_codex_store(&mut codex, &homes.codex_sqlite)
            .await
            .unwrap();
        assert!(codex_exists(&mut codex, ROOT).await.unwrap());
        let opencode =
            match OpencodeServer::start_with(OsStr::new("opencode"), &homes, env.clone()).await {
                Err(error) if error.binary_missing() => {
                    codex.close().await;
                    eprintln!("skipping installed provider test: OpenCode not found");
                    return;
                }
                result => result.unwrap(),
            };
        let opencode_id = opencode.create_session_fixture(None).await.unwrap();
        let diff = homes
            .opencode_data
            .join(format!("opencode/storage/session_diff/{opencode_id}.json"));
        fs::create_dir_all(diff.parent().unwrap()).unwrap();
        fs::write(&diff, b"[]").unwrap();
        let claude = homes.claude_config.join("projects/agent");
        fs::create_dir_all(claude.join(CHILD)).unwrap();
        fs::write(claude.join(format!("{CHILD}.jsonl")), b"fixture").unwrap();

        let repos = dir.path().join("repos");
        let engine = RuntimeEngine::new().with_repos_dir(Some(repos.clone()));
        let agent = AgentId::new("41");
        let lists = engine.session_lists().unwrap();
        for (provider, id) in [
            (Provider::Claude, CHILD),
            (Provider::Codex, ROOT),
            (Provider::Opencode, opencode_id.as_str()),
        ] {
            lists
                .started(&agent, provider, id, None, false, None)
                .unwrap();
        }
        let reply = engine
            .handle_command(Command::RemoveAgent { agent_id: agent })
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reply["done"], true, "{reply}");
        let trash = repos.join("runtime/.trash");
        assert_eq!(fs::read_dir(&trash).unwrap().count(), 1);
        let servers = Mutex::new(Some(ExactServers {
            codex: Some(codex),
            opencode: Some(opencode),
            attempted: BTreeSet::from([Provider::Codex, Provider::Opencode]),
        }));
        let homes = Arc::new(homes);
        let temp_homes = homes.clone();
        let mut worker = engine
            .start_agent_trash(move |entries| {
                let servers = servers.lock().unwrap().take().expect("one provider pass");
                let homes = temp_homes.clone();
                async move { run_delete_pass(entries, &homes, servers).await }
            })
            .unwrap();
        tokio::time::timeout(Duration::from_secs(30), worker.finish())
            .await
            .unwrap();
        assert_eq!(fs::read_dir(trash).unwrap().count(), 0);
        assert_eq!(fs::read_dir(claude).unwrap().count(), 0);
        assert!(!codex_rollout.exists());
        assert!(!diff.exists());
        let opencode = OpencodeServer::start_with(OsStr::new("opencode"), &homes, env)
            .await
            .unwrap();
        assert!(!opencode_exists(&opencode, &opencode_id).await.unwrap());
        opencode.close().await;
    }
}
