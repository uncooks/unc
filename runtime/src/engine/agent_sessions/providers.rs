use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsStr,
    fs,
    future::Future,
    io::{self, BufRead, BufReader},
    path::{Path, PathBuf},
    time::Duration,
};

use reqwest::{Method, StatusCode};
use serde::Deserialize;
use serde_json::{json, Value};

use super::{invalid, valid_name, Provider};
use crate::{
    adapter::provider_server::{CodexServer, OpencodeServer, ServerError},
    agent_env::{agent_base_env, ProviderHomes},
    safe_remove::PinnedRoot,
};

const CONVERSATION_REQUEST_TIMEOUT: Duration = Duration::from_secs(180);
const CODEX_PAGE_SIZE: u32 = 1_000;
const OPENCODE_GLOBAL_LIMIT: usize = 1_000_000;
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
    pub(super) parent: Option<String>,
}

pub(in crate::engine) struct CompleteInventory {
    provider: Provider,
    sessions: BTreeMap<String, Conversation>,
}

impl CompleteInventory {
    pub(super) fn new(provider: Provider) -> Self {
        Self {
            provider,
            sessions: BTreeMap::new(),
        }
    }

    pub(super) fn insert(&mut self, session: Conversation) -> io::Result<()> {
        if self.sessions.insert(session.id.clone(), session).is_some() {
            return Err(invalid("duplicate conversation in provider inventory"));
        }
        Ok(())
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
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error("Codex did not confirm the runtime SQLite store")]
    CodexStore,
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
        self.rpc_with_timeout(method, params, CONVERSATION_REQUEST_TIMEOUT)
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
                    if !codex_uuid(&row.id)
                        || !row.cwd.is_absolute()
                        || Some(row.id.as_str()) == ancestor
                    {
                        return Err(ServerError::InvalidResponse.into());
                    }
                    inventory.insert(Conversation {
                        id: row.id,
                        cwd: Some(row.cwd),
                        created_ms: Some(
                            row.created_at
                                .checked_mul(1_000)
                                .ok_or(ServerError::InvalidResponse)?,
                        ),
                        parent: None,
                    })?;
                }
                match response.get("nextCursor") {
                    Some(Value::Null) => break,
                    Some(Value::String(next))
                        if !next.is_empty() && cursors.insert(next.clone()) && !data.is_empty() =>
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
    pub inventory: CompleteInventory,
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
            Ok(inventory) => Ok(Self { server, inventory }),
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
    if rows.len() >= OPENCODE_GLOBAL_LIMIT {
        return Err(ServerError::InvalidResponse.into());
    }
    let mut inventory = CompleteInventory::new(Provider::Opencode);
    for row in rows {
        if !opencode_id(&row.id)
            || !row.directory.is_absolute()
            || row.parent.as_deref().is_some_and(|id| !opencode_id(id))
        {
            return Err(ServerError::InvalidResponse.into());
        }
        inventory.insert(Conversation {
            id: row.id,
            cwd: Some(row.directory),
            created_ms: Some(row.time.created),
            parent: row.parent,
        })?;
    }
    Ok(inventory)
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
    pub inventory: CompleteInventory,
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
        let initial = async {
            let route =
                format!("/experimental/session?archived=true&limit={OPENCODE_GLOBAL_LIMIT}");
            let response = server
                .request_with_timeout(Method::GET, &route, CONVERSATION_REQUEST_TIMEOUT)
                .await?;
            if response.status() != StatusCode::OK
                || response.headers().contains_key("x-next-cursor")
            {
                return Err(ServerError::InvalidResponse.into());
            }
            let rows = response.json().await.map_err(|error| {
                if error.is_timeout() {
                    ServerError::Timeout
                } else {
                    ServerError::InvalidResponse
                }
            })?;
            opencode_snapshot(rows)
        }
        .await;
        match initial {
            Ok(inventory) => Ok(Self { server, inventory }),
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

    pub(in crate::engine) async fn close(self) {
        self.server.close().await;
    }
}

fn read_claude_row(reader: &mut impl BufRead, bytes: &mut Vec<u8>) -> io::Result<bool> {
    bytes.clear();
    loop {
        let buffer = reader.fill_buf()?;
        if buffer.is_empty() {
            return Ok(!bytes.is_empty());
        }
        let length = buffer
            .iter()
            .position(|&b| b == b'\n')
            .map_or(buffer.len(), |pos| pos + 1);
        if bytes.len() + length > MAX_CLAUDE_ROW_BYTES {
            return Err(invalid("Claude transcript row exceeds limit"));
        }
        let newline = buffer[length - 1] == b'\n';
        bytes.extend_from_slice(&buffer[..length]);
        reader.consume(length);
        if newline {
            return Ok(true);
        }
    }
}

fn claude_conversation(project: &PinnedRoot, name: &Path, id: &str) -> io::Result<Conversation> {
    let mut reader = BufReader::new(project.open_regular(name)?);
    let mut bytes = Vec::new();
    while read_claude_row(&mut reader, &mut bytes)? {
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
                    cwd: Some(cwd),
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

pub(in crate::engine) struct ClaudeInventory {
    projects: Vec<PinnedRoot>,
    pub inventory: CompleteInventory,
}

impl ClaudeInventory {
    pub(in crate::engine) fn open(homes: &ProviderHomes) -> Result<Self, ProviderError> {
        let config = match PinnedRoot::admit(&homes.claude_config, false) {
            Ok(root) => Some(root),
            Err(error) if error.kind() == io::ErrorKind::NotFound => None,
            Err(error) => return Err(error.into()),
        };
        let mut result = Self {
            projects: Vec::new(),
            inventory: CompleteInventory::new(Provider::Claude),
        };
        let Some(config) = config else {
            return Ok(result);
        };
        let projects = match config.child(Path::new("projects"), false) {
            Ok(projects) => projects,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(result),
            Err(error) => return Err(error.into()),
        };
        for project in fs::read_dir(projects.descriptor_path())? {
            let project = project?;
            if project.file_type()?.is_file() {
                continue;
            }
            let project = projects.child(Path::new(&project.file_name()), false)?;
            for session in fs::read_dir(project.descriptor_path())? {
                let session = session?;
                let name = session.file_name();
                let Some(id) = name
                    .to_str()
                    .and_then(|name| name.strip_suffix(".jsonl"))
                    .filter(|id| codex_uuid(id))
                else {
                    continue;
                };
                let conversation = claude_conversation(&project, Path::new(&name), id)?;
                result.inventory.insert(conversation)?;
            }
            result.projects.push(project);
        }
        Ok(result)
    }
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
            json!({"data": [codex_row(ROOT, "/repos")], "nextCursor": null}),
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
        let row = claude_conversation(&project, Path::new(&file), CHILD).unwrap();
        assert_eq!(
            row.cwd.as_deref(),
            Some(Path::new("/repos/worktrees/a_b/41"))
        );
        assert_eq!(row.created_ms, Some(1_767_323_045_001));
    }
}
