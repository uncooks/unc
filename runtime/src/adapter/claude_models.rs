//! Live Claude model catalog discovery via the Anthropic Models API.
//!
//! `GET /v1/models` supplies concrete ids, context windows, output limits, and
//! effort support. Discovery follows bounded pagination. Startup uses a cached
//! catalog when available, then refreshes it in the background. Probe failure
//! preserves cached models or uses the static fallback on a cold host.
//!
//! ## Credentials
//!
//! Read at runtime only, never persisted by us: the Claude Code OAuth access token from
//! `<claude config dir>/.credentials.json`, or on macOS from the login
//! Keychain item Claude Code stores it in. Neither value is ever logged —
//! see `resolve_auth`. Users authenticating through an `apiKeyHelper`,
//! Bedrock, or Vertex have no reachable token here; that is
//! an expected `None`, not an error, and the static fallback covers it.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, RwLock, Weak};
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::Value;

use crate::types::{ModelEntry, ModelTier};

const MODELS_URL: &str = "https://api.anthropic.com/v1/models?limit=100";
const ANTHROPIC_VERSION: &str = "2023-06-01";
/// Required when authenticating with an OAuth bearer token rather than an
/// API key; `/v1/messages` rejects the token without it, so we send it on
/// every OAuth request for consistency.
const OAUTH_BETA: &str = "oauth-2025-04-20";
const DISCOVERY_TIMEOUT: Duration = Duration::from_secs(10);

/// The real 1M context window, as reported by the API. Note this is
/// 1,000,000 — *not* 1,048,576, which the previous hardcoded catalog used.
const CONTEXT_1M: u32 = 1_000_000;
const CONTEXT_200K: u32 = 200_000;

/// Effort levels in canonical progression order. The API reports support per
/// level as an unordered object, so we iterate this list to produce a stable,
/// meaningful order rather than relying on JSON key ordering.
const EFFORT_ORDER: &[&str] = &["low", "medium", "high", "xhigh", "max"];

/// Capabilities of a single concrete model (e.g. `claude-sonnet-5`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelCaps {
    /// Concrete API model id, e.g. `claude-sonnet-4-5-20250929`.
    pub id: String,
    /// Release timestamp; drives "newest version wins" per family. `None`
    /// sorts oldest so a model missing the field can never displace a dated
    /// one.
    pub created_at: Option<DateTime<Utc>>,
    pub context_length: Option<u32>,
    pub output_limit: Option<u32>,
    /// Supported reasoning-effort levels in canonical order; empty means the
    /// model has no effort setting (e.g. Haiku 4.5).
    pub efforts: Vec<String>,
}

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct ModelsResponse {
    #[serde(default)]
    data: Vec<ApiModel>,
    #[serde(default)]
    has_more: bool,
    #[serde(default)]
    last_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ApiModel {
    id: String,
    #[serde(default)]
    created_at: Option<DateTime<Utc>>,
    #[serde(default)]
    max_input_tokens: Option<u32>,
    #[serde(default)]
    max_tokens: Option<u32>,
    /// Kept untyped: the capability tree is large, evolves independently of
    /// us, and we only read `effort`. Typing it would turn every unrelated
    /// API addition into a parse failure.
    #[serde(default)]
    capabilities: Option<Value>,
}

impl From<ApiModel> for ModelCaps {
    fn from(m: ApiModel) -> Self {
        let efforts = efforts_from(m.capabilities.as_ref().and_then(|c| c.get("effort")));
        ModelCaps {
            id: m.id,
            created_at: m.created_at,
            context_length: m.max_input_tokens,
            output_limit: m.max_tokens,
            efforts,
        }
    }
}

/// Extract supported effort levels from `capabilities.effort`.
///
/// Shape: `{"supported": true, "low": {"supported": true}, ...}`. A model
/// with `supported: false` (Haiku 4.5, Sonnet 4.5) has no effort setting at
/// all, so we return empty without inspecting the per-level keys.
fn efforts_from(effort: Option<&Value>) -> Vec<String> {
    let Some(effort) = effort else {
        return Vec::new();
    };
    if !effort
        .get("supported")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return Vec::new();
    }
    EFFORT_ORDER
        .iter()
        .filter(|level| {
            effort
                .get(**level)
                .and_then(|l| l.get("supported"))
                .and_then(Value::as_bool)
                .unwrap_or(false)
        })
        .map(|level| (*level).to_string())
        .collect()
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

/// A resolved credential. Deliberately has no `Debug`/`Display` impl so a
/// token cannot reach a log line through `{:?}` on an enclosing struct.
enum Auth {
    OAuth(String),
}

impl Auth {
    /// Describes the credential *source* for logging. Never includes the
    /// secret itself.
    fn source(&self) -> &'static str {
        match self {
            Auth::OAuth(_) => "claude-code-oauth",
        }
    }
}

/// Claude Code's stored credentials JSON: `<config dir>/.credentials.json`,
/// or on macOS the login Keychain item Claude Code writes instead of the file.
async fn read_claude_credentials() -> Option<String> {
    let path = super::claude_jsonl::claude_config_dir().join(".credentials.json");
    if let Ok(raw) = tokio::fs::read_to_string(&path).await {
        return Some(raw);
    }
    #[cfg(target_os = "macos")]
    {
        read_keychain_credentials().await
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

/// How long a Keychain read may wait, including a macOS access prompt.
#[cfg(target_os = "macos")]
const KEYCHAIN_READ_TIMEOUT: Duration = Duration::from_secs(60);

#[cfg(target_os = "macos")]
async fn read_keychain_credentials() -> Option<String> {
    let config_dir = std::env::var("CLAUDE_CONFIG_DIR")
        .ok()
        .filter(|dir| !dir.is_empty());
    let output = tokio::time::timeout(
        KEYCHAIN_READ_TIMEOUT,
        crate::sandbox::tokio_tool_command("/usr/bin/security")
            .args(["find-generic-password", "-s"])
            .arg(keychain_service(config_dir.as_deref()))
            .arg("-w")
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    if !output.status.success() {
        return None;
    }
    String::from_utf8(output.stdout).ok()
}

/// The Keychain service Claude Code stores credentials under:
/// `Claude Code-credentials`, suffixed with the first 8 hex digits of the
/// SHA-256 of `CLAUDE_CONFIG_DIR` when that is set.
#[cfg(any(target_os = "macos", test))]
fn keychain_service(config_dir: Option<&str>) -> String {
    use sha2::{Digest, Sha256};
    match config_dir {
        None => "Claude Code-credentials".to_string(),
        Some(dir) => {
            let digest = Sha256::digest(dir.as_bytes());
            let suffix: String = digest[..4].iter().map(|b| format!("{b:02x}")).collect();
            format!("Claude Code-credentials-{suffix}")
        }
    }
}

/// Resolve the Claude Code OAuth credential for the Models API.
///
/// Returns `None` when no usable credential is available — an expected
/// outcome for `apiKeyHelper` / Bedrock / Vertex setups, not an error. Logs
/// its own reason on every `None` path, so the caller must not add a second
/// (and possibly contradictory) message.
async fn resolve_auth() -> Option<Auth> {
    let Some(oauth) = read_claude_credentials()
        .await
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|parsed| parsed.get("claudeAiOauth").cloned())
    else {
        tracing::info!(
            "claude model discovery: no Claude Code OAuth token; \
             using static model catalog"
        );
        return None;
    };
    // Skip an already-expired token rather than spending a request to be told
    // 401 and warning about it on every boot.
    if let Some(expires_ms) = oauth.get("expiresAt").and_then(Value::as_i64) {
        if expires_ms <= Utc::now().timestamp_millis() {
            tracing::info!(
                "claude model discovery: Claude Code OAuth token expired; \
                 using static model catalog"
            );
            return None;
        }
    }
    let token = oauth
        .get("accessToken")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    if token.is_empty() {
        tracing::info!(
            "claude model discovery: Claude Code credentials have no usable access token; \
             using static model catalog"
        );
        return None;
    }
    Some(Auth::OAuth(token.to_string()))
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

/// Query `GET /v1/models`. `None` on any failure — callers fall back to the
/// static tables.
pub async fn discover_claude_models() -> Option<Vec<ModelCaps>> {
    // resolve_auth logs its own reason on every None path.
    let auth = resolve_auth().await?;

    let client = match reqwest::Client::builder()
        .timeout(DISCOVERY_TIMEOUT)
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            tracing::warn!(err = %e, "claude model discovery: reqwest client build failed");
            return None;
        }
    };

    tokio::time::timeout(
        DISCOVERY_TIMEOUT,
        discover_pages(&client, MODELS_URL, &auth),
    )
    .await
    .ok()
    .flatten()
}

async fn discover_pages(
    client: &reqwest::Client,
    endpoint: &str,
    auth: &Auth,
) -> Option<Vec<ModelCaps>> {
    let mut cursor: Option<String> = None;
    let mut cursors = HashSet::new();
    let mut ids = HashSet::new();
    let mut models = Vec::new();
    for _ in 0..20 {
        let mut url = url::Url::parse(endpoint).ok()?;
        if let Some(cursor) = &cursor {
            url.query_pairs_mut().append_pair("after_id", cursor);
        }
        let mut req = client
            .get(url)
            .header("anthropic-version", ANTHROPIC_VERSION);
        req = match auth {
            Auth::OAuth(t) => req
                .header("authorization", format!("Bearer {t}"))
                .header("anthropic-beta", OAUTH_BETA),
        };
        let response = req.send().await.ok()?;
        if !response.status().is_success() {
            tracing::info!(status = %response.status(), auth = auth.source(), "claude model discovery: request rejected");
            return None;
        }
        let page: ModelsResponse = response.json().await.ok()?;
        let next = page
            .last_id
            .or_else(|| page.data.last().map(|m| m.id.clone()));
        for model in page.data {
            if ids.insert(model.id.clone()) {
                models.push(ModelCaps::from(model));
            }
            if models.len() >= super::catalog::MAX_MODELS_PER_ADAPTER {
                break;
            }
        }
        if !page.has_more || models.len() >= super::catalog::MAX_MODELS_PER_ADAPTER {
            break;
        }
        match next {
            Some(next) if cursors.insert(next.clone()) => cursor = Some(next),
            _ => break,
        }
    }
    if models.is_empty() {
        None
    } else {
        Some(models)
    }
}

// ---------------------------------------------------------------------------
// Family grouping / alias resolution
// ---------------------------------------------------------------------------

/// Extract the family alias from a concrete model id.
///
/// `claude-<family>-<version…>` → `<family>`, where the version starts at the
/// first `-` followed by a digit: `claude-sonnet-4-5-20250929` → `sonnet`,
/// `claude-fable-5` → `fable`.
///
/// The family must be purely alphabetic, which rejects legacy
/// `claude-3-opus-20240229`-style ids (they would otherwise yield `3-opus`,
/// not a valid CLI alias). Rejected ids are still resolvable by exact id for
/// context-window lookups; they are just never advertised as a selectable
/// alias.
pub fn family_of(id: &str) -> Option<&str> {
    let rest = id.strip_prefix("claude-")?;
    let bytes = rest.as_bytes();
    let end = (0..bytes.len())
        .find(|&i| bytes[i] == b'-' && bytes.get(i + 1).is_some_and(|c| c.is_ascii_digit()))?;
    let family = &rest[..end];
    if family.is_empty() || !family.bytes().all(|c| c.is_ascii_alphabetic()) {
        return None;
    }
    Some(family)
}

/// Tier of a Claude family; families not listed are not classified.
pub fn tier_of(family: &str) -> Option<ModelTier> {
    match family {
        "fable" => Some(ModelTier::Frontier),
        "opus" => Some(ModelTier::Deep),
        "sonnet" => Some(ModelTier::Fast),
        _ => None,
    }
}

/// Claude versions use hyphens. A final eight-digit release date belongs to
/// the concrete id and is excluded from the displayed version.
fn version_of(id: &str, family: &str) -> Option<String> {
    let version = id.strip_prefix(&format!("claude-{family}-"))?;
    let mut components: Vec<_> = version.split('-').collect();
    if components.len() > 1
        && components
            .last()
            .is_some_and(|n| n.len() == 8 && n.bytes().all(|c| c.is_ascii_digit()))
    {
        components.pop();
    }
    if components
        .iter()
        .any(|n| n.is_empty() || !n.bytes().all(|c| c.is_ascii_digit()))
    {
        return None;
    }
    Some(components.join("."))
}

/// Family entry followed by every concrete version. Newest is selected by
/// created_at descending, then exact id descending, independently of API order.
pub fn advertised_from(models: &[ModelCaps]) -> Vec<ModelEntry> {
    let mut families: HashMap<&str, Vec<&ModelCaps>> = HashMap::new();
    let mut standalone = Vec::new();
    let mut seen = HashSet::new();
    for model in models {
        if !seen.insert(&model.id) {
            continue;
        }
        if let Some(family) = family_of(&model.id).filter(|f| version_of(&model.id, f).is_some()) {
            families.entry(family).or_default().push(model);
        } else {
            standalone.push(model);
        }
    }
    for versions in families.values_mut() {
        versions.sort_by(|a, b| (b.created_at, &b.id).cmp(&(a.created_at, &a.id)));
    }
    let mut families: Vec<_> = families.into_iter().collect();
    families.sort_by(|(a, av), (b, bv)| {
        bv[0]
            .created_at
            .cmp(&av[0].created_at)
            .then_with(|| a.cmp(b))
    });
    let entry = |caps: &ModelCaps| ModelEntry {
        tier: None,
        id: caps.id.clone(),
        family: None,
        version: None,
        label: None,
        resolves_to: None,
        context_length: caps.context_length,
        output_limit: caps.output_limit,
        efforts: caps.efforts.clone(),
    };
    let mut out = Vec::new();
    for (family, versions) in families {
        let mut alias = entry(versions[0]);
        alias.resolves_to = Some(alias.id.clone());
        alias.id = family.into();
        alias.family = Some(family.into());
        alias.version = version_of(&versions[0].id, family);
        alias.label = Some(super::codex_models::label(family));
        alias.tier = tier_of(family);
        out.push(alias);
        for caps in versions {
            let mut concrete = entry(caps);
            concrete.family = Some(family.into());
            concrete.version = version_of(&caps.id, family);
            concrete.tier = tier_of(family);
            concrete.label = Some(format!(
                "{} {}",
                super::codex_models::label(family),
                concrete.version.as_deref().unwrap()
            ));
            out.push(concrete);
        }
    }
    out.extend(standalone.into_iter().map(entry));
    out
}

/// What a `model` string from the JSONL tells us about the context window.
///
/// The two "no number available" cases must stay distinguishable: one means
/// the line came from a real model we simply can't size, the other means the
/// string doesn't name a model at all. Callers treat them very differently —
/// collapsing both into `None` previously let a sizing gap silently disable
/// token accounting.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelWindow {
    /// A real model with a known window.
    Sized(u32),
    /// Names a real model, but no width is available. Leave the current
    /// window as-is — but the line is genuine, so keep counting its usage.
    UnknownWidth,
    /// Not a model at all: Claude Code's angle-bracketed pseudo-tags
    /// (`<synthetic>`) on notices it renders itself. These carry an all-zero
    /// usage block, so the line must be excluded from usage accounting
    /// entirely.
    ///
    /// Only ever produced by positively recognising such a tag — never as a
    /// fall-through for an unfamiliar string, since callers use it to discard
    /// a line's usage.
    NotAModel,
}

/// Classify a `model` string against a discovered list and an advertised
/// catalog.
///
/// Accepts concrete ids (`claude-sonnet-5`, what Claude Code writes to its
/// JSONL) and bare family aliases (`opus`, which appears when the session was
/// launched with `--model opus`).
///
/// Kept pure so the resolution order is testable without touching the
/// process-global caches or the network.
pub fn classify_in(models: &[ModelCaps], catalog: &[ModelEntry], model: &str) -> ModelWindow {
    // `NotAModel` must be a positive identification, never a fall-through.
    // Claude Code marks lines it renders itself with an angle-bracketed
    // pseudo-tag (`<synthetic>`); nothing else in the JSONL uses that shape.
    //
    // Defaulting to `NotAModel` instead would mean any unfamiliar tag — a new
    // family alias on a credential-less runtime, say — silently disables the
    // caller's usage accounting for the whole session. Erring toward
    // `UnknownWidth` costs only a stale window number.
    if model.starts_with('<') {
        return ModelWindow::NotAModel;
    }
    if let Some(width) = catalog
        .iter()
        .find(|m| m.id == model)
        .and_then(|m| m.context_length)
    {
        return ModelWindow::Sized(width);
    }
    if let Some(caps) = models.iter().find(|m| m.id == model) {
        // Discovery knows this id, so it is definitely a real model — but the
        // width is optional on the wire. Fall through to the static table
        // rather than reporting "unknown" and losing the line's usage.
        return match caps.context_length {
            Some(width) => ModelWindow::Sized(width),
            None if model.starts_with("claude-") => {
                ModelWindow::Sized(fallback_context_window(model))
            }
            None => ModelWindow::UnknownWidth,
        };
    }
    // Discovery missed: unavailable, or a model newer than the cached list.
    if model.starts_with("claude-") {
        return ModelWindow::Sized(fallback_context_window(model));
    }
    match alias_context_window(catalog, model) {
        Some(width) => ModelWindow::Sized(width),
        // An alias we don't know — e.g. a family shipped after this build, on
        // a runtime that couldn't reach discovery. Still a real model, so the
        // caller must keep counting its usage.
        None => ModelWindow::UnknownWidth,
    }
}

// ---------------------------------------------------------------------------
// Static fallback
// ---------------------------------------------------------------------------

/// Model families with a 1M context window, matched as substrings of the id.
///
/// Listing 1M explicitly (rather than the old `contains("opus-4")` rule, which
/// swallowed the 200k `opus-4-5` and `opus-4-1`) makes the table
/// order-insensitive: anything not named here falls through to 200k.
/// Every entry must also be a family present in `fallback_catalog`, so that a
/// concrete id and its bare alias never disagree. That rules out
/// Glasswing-only families such as `mythos`: advertising them to accounts
/// that cannot use them would be worse than relying on discovery, which
/// covers Glasswing users (they authenticate, so the probe succeeds).
const CONTEXT_1M_MODELS: &[&str] = &[
    "opus-4-6",
    "opus-4-7",
    "opus-4-8",
    "sonnet-4-5",
    "sonnet-4-6",
    "sonnet-5",
    "fable-5",
];

/// Context window for a concrete model id when live discovery is unavailable.
///
/// Values verified against `GET /v1/models`.
///
/// Concrete ids only. Bare aliases (`opus`) are handled by
/// `alias_context_window`, since a family name carries no version to match
/// against.
///
/// ## Known drift on the credential-less path
///
/// A model released after this table was written falls through to 200k even
/// if its family is 1M — `claude-sonnet-9` would read 200k. The direction is
/// deliberate (over-reporting hides imminent context exhaustion, which is the
/// worse failure), but note nothing clamps the readout, so an under-reported
/// window shows as a >100% bar rather than a merely pessimistic one.
///
/// This is drift of exactly the kind live discovery exists to eliminate, and
/// it is accepted only because it cannot reach a runtime that can talk to the
/// API: discovery picks up new models the moment they ship. It is reachable
/// solely by Keychain / `apiKeyHelper` / Bedrock / Vertex setups, whose remedy
/// is refreshing this table. Inheriting the family's window instead would fix
/// the common case but break `claude-opus-4-5-20251101` (family `opus` is 1M,
/// that version is 200k), so it needs this function to distinguish "known
/// 200k" from "unknown id" first.
pub fn fallback_context_window(model: &str) -> u32 {
    if CONTEXT_1M_MODELS.iter().any(|m| model.contains(m)) {
        CONTEXT_1M
    } else {
        CONTEXT_200K
    }
}

/// Context window for a bare family alias, e.g. `opus` — which Claude Code
/// writes to its JSONL when the session was launched with `--model opus`.
///
/// Read from the advertised catalog so the alias and catalog views cannot
/// disagree: a substring scan against `CONTEXT_1M_MODELS` would report 200k
/// for every alias, since that table holds only versioned ids.
fn alias_context_window(catalog: &[ModelEntry], alias: &str) -> Option<u32> {
    catalog
        .iter()
        .find(|entry| entry.id == alias)
        .and_then(|entry| entry.context_length)
}

/// Advertised catalog when live discovery is unavailable.
///
/// Mirrors what discovery would have produced from the current model list, so
/// an offline runtime still offers the same four families. Values verified
/// against `GET /v1/models`; refresh when a new family ships.
pub fn fallback_catalog() -> Vec<ModelEntry> {
    let full_effort: Vec<String> = EFFORT_ORDER.iter().map(|s| (*s).to_string()).collect();
    vec![
        ModelEntry {
            tier: tier_of("sonnet"),
            family: Some("sonnet".into()),
            version: None,
            label: Some("Sonnet".into()),
            resolves_to: None,
            id: "sonnet".into(),
            context_length: Some(CONTEXT_1M),
            output_limit: Some(128_000),
            efforts: full_effort.clone(),
        },
        ModelEntry {
            tier: tier_of("fable"),
            family: Some("fable".into()),
            version: None,
            label: Some("Fable".into()),
            resolves_to: None,
            id: "fable".into(),
            context_length: Some(CONTEXT_1M),
            output_limit: Some(128_000),
            efforts: full_effort.clone(),
        },
        ModelEntry {
            tier: tier_of("opus"),
            family: Some("opus".into()),
            version: None,
            label: Some("Opus".into()),
            resolves_to: None,
            id: "opus".into(),
            context_length: Some(CONTEXT_1M),
            output_limit: Some(128_000),
            efforts: full_effort,
        },
        ModelEntry {
            tier: tier_of("haiku"),
            family: Some("haiku".into()),
            version: None,
            label: Some("Haiku".into()),
            resolves_to: None,
            id: "haiku".into(),
            context_length: Some(CONTEXT_200K),
            output_limit: Some(64_000),
            efforts: Vec::new(),
        },
    ]
}

// ---------------------------------------------------------------------------
// Process-global cache
// ---------------------------------------------------------------------------

static CONTEXT_CATALOG: RwLock<Weak<super::AdapterCatalog>> = RwLock::new(Weak::new());

/// JSONL sizing reads the same catalog lock as spawn resolution and handshakes.
pub fn install_catalog(catalog: &Arc<super::AdapterCatalog>) {
    *CONTEXT_CATALOG.write().unwrap_or_else(|e| e.into_inner()) = Arc::downgrade(catalog);
}

pub fn context_window_for(model: &str) -> ModelWindow {
    let catalog = CONTEXT_CATALOG
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .upgrade();
    match catalog {
        Some(catalog) => catalog.classify_claude_model(model),
        None => classify_in(&[], &fallback_catalog(), model),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keychain_service_suffixes_the_config_dir_hash() {
        assert_eq!(keychain_service(None), "Claude Code-credentials");
        assert_eq!(
            keychain_service(Some("/Users/joe/.claude-example")),
            "Claude Code-credentials-45e880c5"
        );
    }

    fn caps(id: &str, created: &str, ctx: u32, out: u32, efforts: &[&str]) -> ModelCaps {
        ModelCaps {
            id: id.to_string(),
            created_at: Some(created.parse().expect("valid RFC3339")),
            context_length: Some(ctx),
            output_limit: Some(out),
            efforts: efforts.iter().map(|s| (*s).to_string()).collect(),
        }
    }

    /// The live `GET /v1/models` response as of this change — ids, dates,
    /// limits, and effort levels transcribed verbatim — used to pin
    /// family/alias resolution against real data.
    fn live_catalog() -> Vec<ModelCaps> {
        let all = &["low", "medium", "high", "xhigh", "max"];
        let no_xhigh = &["low", "medium", "high", "max"];
        vec![
            caps(
                "claude-sonnet-5",
                "2026-06-29T00:00:00Z",
                1_000_000,
                128_000,
                all,
            ),
            caps(
                "claude-fable-5",
                "2026-06-07T00:00:00Z",
                1_000_000,
                128_000,
                all,
            ),
            caps(
                "claude-opus-4-8",
                "2026-05-28T00:00:00Z",
                1_000_000,
                128_000,
                all,
            ),
            caps(
                "claude-opus-4-7",
                "2026-04-14T00:00:00Z",
                1_000_000,
                128_000,
                all,
            ),
            caps(
                "claude-sonnet-4-6",
                "2026-02-17T00:00:00Z",
                1_000_000,
                128_000,
                no_xhigh,
            ),
            caps(
                "claude-opus-4-6",
                "2026-02-04T00:00:00Z",
                1_000_000,
                128_000,
                no_xhigh,
            ),
            caps(
                "claude-opus-4-5-20251101",
                "2025-11-24T00:00:00Z",
                200_000,
                64_000,
                &["low", "medium", "high"],
            ),
            caps(
                "claude-haiku-4-5-20251001",
                "2025-10-15T00:00:00Z",
                200_000,
                64_000,
                &[],
            ),
            caps(
                "claude-sonnet-4-5-20250929",
                "2025-09-29T00:00:00Z",
                1_000_000,
                64_000,
                &[],
            ),
            caps(
                "claude-opus-4-1-20250805",
                "2025-08-05T00:00:00Z",
                200_000,
                32_000,
                &[],
            ),
        ]
    }

    #[tokio::test]
    async fn pagination_keeps_versions_and_stops_on_repeated_cursor() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        let calls = Arc::new(AtomicUsize::new(0));
        let requests = calls.clone();
        let app = axum::Router::new().route("/models", axum::routing::get(move |uri: axum::http::Uri| {
            let calls = requests.clone();
            async move {
                calls.fetch_add(1, Ordering::SeqCst);
                let page = if uri.query().is_none() {
                    serde_json::json!({"data":[{"id":"claude-opus-4-7"}],"has_more":true,"last_id":"cursor"})
                } else {
                    assert_eq!(uri.query(), Some("after_id=cursor"));
                    serde_json::json!({"data":[{"id":"claude-opus-4-7"},{"id":"claude-opus-4-8"}],"has_more":true,"last_id":"cursor"})
                };
                axum::Json(page)
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/models", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let models = discover_pages(
            &reqwest::Client::new(),
            &endpoint,
            &Auth::OAuth("test".into()),
        )
        .await
        .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert_eq!(models.len(), 2);
        assert_eq!(advertised_from(&models).len(), 3);
        server.abort();
    }

    #[test]
    fn concrete_catalog_precedes_static_window() {
        let mut catalog = fallback_catalog();
        let mut concrete = catalog[0].clone();
        concrete.id = "claude-opus-99".into();
        concrete.context_length = Some(2_000_000);
        catalog.push(concrete);
        assert_eq!(
            classify_in(&[], &catalog, "claude-opus-99"),
            ModelWindow::Sized(2_000_000)
        );
    }

    // --- family parsing ---

    #[test]
    fn family_parsed_from_concrete_ids() {
        assert_eq!(family_of("claude-sonnet-5"), Some("sonnet"));
        assert_eq!(family_of("claude-fable-5"), Some("fable"));
        assert_eq!(family_of("claude-opus-4-8"), Some("opus"));
        assert_eq!(family_of("claude-sonnet-4-5-20250929"), Some("sonnet"));
        assert_eq!(family_of("claude-haiku-4-5-20251001"), Some("haiku"));
        assert_eq!(family_of("claude-mythos-5"), Some("mythos"));
    }

    #[test]
    fn family_rejects_legacy_and_malformed_ids() {
        // Would yield "3-opus" — not a valid CLI alias.
        assert_eq!(family_of("claude-3-opus-20240229"), None);
        assert_eq!(family_of("claude-2.1"), None);
        assert_eq!(family_of("gpt-5.4"), None);
        assert_eq!(family_of("sonnet"), None);
    }

    // --- advertised catalog ---

    #[test]
    fn advertises_families_followed_by_all_concrete_versions() {
        let catalog = advertised_from(&live_catalog());
        let ids: Vec<&str> = catalog.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "sonnet",
                "claude-sonnet-5",
                "claude-sonnet-4-6",
                "claude-sonnet-4-5-20250929",
                "fable",
                "claude-fable-5",
                "opus",
                "claude-opus-4-8",
                "claude-opus-4-7",
                "claude-opus-4-6",
                "claude-opus-4-5-20251101",
                "claude-opus-4-1-20250805",
                "haiku",
                "claude-haiku-4-5-20251001"
            ]
        );
        assert_eq!(catalog[0].resolves_to.as_deref(), Some("claude-sonnet-5"));
        let dated = catalog
            .iter()
            .find(|m| m.id == "claude-opus-4-5-20251101")
            .unwrap();
        assert_eq!(dated.version.as_deref(), Some("4.5"));
        assert_eq!(dated.label.as_deref(), Some("Opus 4.5"));

        let sonnet = &catalog[0];
        assert_eq!(sonnet.context_length, Some(1_000_000));
        assert_eq!(sonnet.output_limit, Some(128_000));
        assert_eq!(
            sonnet.efforts,
            vec!["low", "medium", "high", "xhigh", "max"]
        );

        let opus = catalog.iter().find(|e| e.id == "opus").unwrap();
        assert_eq!(opus.context_length, Some(1_000_000));
        assert_eq!(opus.output_limit, Some(128_000));

        let haiku = catalog.iter().find(|e| e.id == "haiku").unwrap();
        assert_eq!(haiku.context_length, Some(200_000));
        assert_eq!(haiku.output_limit, Some(64_000));
        assert!(haiku.efforts.is_empty(), "haiku 4.5 has no effort setting");
    }

    #[test]
    fn family_resolution_is_order_independent() {
        let expected = advertised_from(&live_catalog());
        let mut shuffled = live_catalog();
        shuffled.reverse();
        assert_eq!(advertised_from(&shuffled), expected);

        let mut rotated = live_catalog();
        rotated.rotate_left(5);
        assert_eq!(advertised_from(&rotated), expected);
    }

    #[test]
    fn newest_wins_even_when_listed_last() {
        // Oldest first: the newest must still win.
        let models = vec![
            caps(
                "claude-sonnet-4-6",
                "2026-02-01T00:00:00Z",
                1_000_000,
                128_000,
                &[],
            ),
            caps(
                "claude-sonnet-5",
                "2026-06-29T00:00:00Z",
                1_000_000,
                128_000,
                &["max"],
            ),
        ];
        let catalog = advertised_from(&models);
        assert_eq!(catalog.len(), 3);
        assert_eq!(catalog[0].efforts, vec!["max"], "resolved to sonnet-5");
    }

    #[test]
    fn missing_created_at_never_displaces_a_dated_model() {
        let mut undated = caps("claude-sonnet-4-6", "2026-02-01T00:00:00Z", 200_000, 1, &[]);
        undated.created_at = None;
        let models = vec![
            caps(
                "claude-sonnet-5",
                "2026-06-29T00:00:00Z",
                1_000_000,
                128_000,
                &[],
            ),
            undated,
        ];
        let catalog = advertised_from(&models);
        assert_eq!(catalog[0].context_length, Some(1_000_000));
    }

    #[test]
    fn families_carry_their_tier_on_the_alias_and_every_version() {
        let catalog = advertised_from(&live_catalog());
        let tier = |id: &str| catalog.iter().find(|e| e.id == id).unwrap().tier;
        for (id, expected) in [
            ("fable", Some(ModelTier::Frontier)),
            ("claude-fable-5", Some(ModelTier::Frontier)),
            ("opus", Some(ModelTier::Deep)),
            ("claude-opus-4-5-20251101", Some(ModelTier::Deep)),
            ("sonnet", Some(ModelTier::Fast)),
            ("claude-sonnet-4-6", Some(ModelTier::Fast)),
            ("haiku", None),
            ("claude-haiku-4-5-20251001", None),
        ] {
            assert_eq!(tier(id), expected, "{id}");
        }
        let legacy = vec![caps(
            "claude-3-opus-20240229",
            "2024-02-29T00:00:00Z",
            200_000,
            4096,
            &[],
        )];
        assert_eq!(advertised_from(&legacy)[0].tier, None);
        let fallback = fallback_catalog();
        let tier = |id: &str| fallback.iter().find(|e| e.id == id).unwrap().tier;
        assert_eq!(tier("fable"), Some(ModelTier::Frontier));
        assert_eq!(tier("opus"), Some(ModelTier::Deep));
        assert_eq!(tier("sonnet"), Some(ModelTier::Fast));
        assert_eq!(tier("haiku"), None);
    }

    #[test]
    fn legacy_only_catalog_advertises_standalone_concrete() {
        let models = vec![caps(
            "claude-3-opus-20240229",
            "2024-02-29T00:00:00Z",
            200_000,
            4096,
            &[],
        )];
        assert_eq!(advertised_from(&models)[0].id, "claude-3-opus-20240229");
    }

    // --- context window lookup ---

    fn classify_live(model: &str) -> ModelWindow {
        let models = live_catalog();
        let catalog = advertised_from(&models);
        classify_in(&models, &catalog, model)
    }

    #[test]
    fn classifies_concrete_ids_from_discovery() {
        assert_eq!(
            classify_live("claude-sonnet-5"),
            ModelWindow::Sized(1_000_000)
        );
        assert_eq!(
            classify_live("claude-sonnet-4-6"),
            ModelWindow::Sized(1_000_000)
        );
        assert_eq!(
            classify_live("claude-opus-4-5-20251101"),
            ModelWindow::Sized(200_000)
        );
        assert_eq!(
            classify_live("claude-haiku-4-5-20251001"),
            ModelWindow::Sized(200_000)
        );
    }

    #[test]
    fn classifies_bare_aliases_from_discovery() {
        // Claude Code writes a bare alias to the JSONL when launched with
        // `--model opus`.
        assert_eq!(classify_live("opus"), ModelWindow::Sized(1_000_000));
        assert_eq!(classify_live("haiku"), ModelWindow::Sized(200_000));
    }

    #[test]
    fn classifies_unknown_claude_id_via_static_table() {
        // Not in discovery, but shaped like a model — size it, don't discard
        // the line.
        assert_eq!(classify_live("claude-nope-9"), ModelWindow::Sized(200_000));
    }

    #[test]
    fn classifies_synthetic_as_not_a_model() {
        assert_eq!(classify_live("<synthetic>"), ModelWindow::NotAModel);
        // Any angle-bracketed pseudo-tag, not just the one we've seen.
        assert_eq!(classify_live("<future-tag>"), ModelWindow::NotAModel);
    }

    /// `NotAModel` discards a line's usage, so it must never be the answer
    /// for a string we merely don't recognise. A family alias shipped after
    /// this build, seen on a runtime that couldn't reach discovery, is still
    /// a real model.
    #[test]
    fn unknown_alias_is_unknown_width_not_synthetic() {
        for unknown in ["mythos", "somefuturefamily", ""] {
            assert_eq!(
                classify_live(unknown),
                ModelWindow::UnknownWidth,
                "{unknown:?} must not be classified as synthetic"
            );
        }
    }

    /// Regression: `max_input_tokens` is optional on the wire, so a
    /// discovered model can arrive with no width. That must not be reported
    /// as `NotAModel` — the tailer skips usage accounting entirely for that
    /// variant, so a renamed/omitted API field would silently stop token
    /// reporting on exactly the runtimes where discovery *succeeded*.
    #[test]
    fn discovered_model_without_a_width_is_never_not_a_model() {
        let mut unsized_model = caps("claude-sonnet-5", "2026-06-29T00:00:00Z", 1, 1, &[]);
        unsized_model.context_length = None;
        let models = vec![unsized_model];
        let catalog = advertised_from(&models);

        let classified = classify_in(&models, &catalog, "claude-sonnet-5");
        assert_ne!(
            classified,
            ModelWindow::NotAModel,
            "a real model must never be classified as synthetic"
        );
        // It is `claude-`-shaped, so the static table can still size it.
        assert_eq!(classified, ModelWindow::Sized(1_000_000));
    }

    /// The same guarantee for a model that is neither sizeable by discovery
    /// nor by the static table: still a real model, so usage must be counted.
    #[test]
    fn unsizeable_non_claude_id_reports_unknown_width_not_synthetic() {
        let mut unsized_model = caps("weird-id", "2026-06-29T00:00:00Z", 1, 1, &[]);
        unsized_model.context_length = None;
        let models = vec![unsized_model];

        assert_eq!(
            classify_in(&models, &[], "weird-id"),
            ModelWindow::UnknownWidth
        );
    }

    // --- static fallback ---

    #[test]
    fn fallback_matches_live_values_for_every_known_model() {
        for (model, expected) in [
            ("claude-sonnet-5", 1_000_000),
            ("claude-sonnet-4-6", 1_000_000),
            ("claude-sonnet-4-5-20250929", 1_000_000),
            ("claude-opus-4-8", 1_000_000),
        ] {
            assert_eq!(
                fallback_context_window(model),
                expected,
                "decimal 1M context regression for {model}"
            );
        }
        for model in live_catalog() {
            assert_eq!(
                fallback_context_window(&model.id),
                model.context_length.unwrap(),
                "fallback disagrees with the live catalog for {}",
                model.id
            );
        }
    }

    #[test]
    fn fallback_does_not_over_match_opus_4() {
        // Regression: `contains("opus-4")` reported these 200k models as 1M.
        assert_eq!(fallback_context_window("claude-opus-4-5-20251101"), 200_000);
        assert_eq!(fallback_context_window("claude-opus-4-1-20250805"), 200_000);
        assert_eq!(fallback_context_window("claude-opus-4-0"), 200_000);
    }

    #[test]
    fn fallback_defaults_unknown_models_to_200k() {
        assert_eq!(fallback_context_window("claude-future-9"), 200_000);
        assert_eq!(fallback_context_window(""), 200_000);
    }

    #[test]
    fn fallback_catalog_offers_all_four_families() {
        let catalog = fallback_catalog();
        let ids: Vec<&str> = catalog.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(ids, vec!["sonnet", "fable", "opus", "haiku"]);
        assert!(catalog
            .iter()
            .all(|m| m.family.as_deref() == Some(m.id.as_str())
                && m.version.is_none()
                && m.resolves_to.is_none()));
        for entry in &catalog {
            assert!(entry.context_length.is_some());
            assert!(entry.output_limit.is_some());
        }
    }

    #[test]
    fn alias_lookup_agrees_with_fallback_catalog() {
        // Regression: a substring scan reports 200k for every alias, because
        // CONTEXT_1M_MODELS only holds versioned ids. An offline runtime
        // launched with `--model opus` must still see 1M.
        let fallback = fallback_catalog();
        for entry in &fallback {
            assert_eq!(
                alias_context_window(&fallback, &entry.id),
                entry.context_length,
                "alias lookup disagrees with the catalog for {}",
                entry.id
            );
        }
        assert_eq!(alias_context_window(&fallback, "opus"), Some(1_000_000));
        assert_eq!(alias_context_window(&fallback, "sonnet"), Some(1_000_000));
        assert_eq!(alias_context_window(&fallback, "fable"), Some(1_000_000));
        assert_eq!(alias_context_window(&fallback, "haiku"), Some(200_000));
        assert_eq!(alias_context_window(&fallback, "nope"), None);
    }

    /// Every 1M substring must belong to a family the fallback catalog also
    /// advertises, or a concrete id and its bare alias disagree — the
    /// `mythos-5` case, where `claude-mythos-5` resolved to 1M but `mythos`
    /// resolved to nothing.
    #[test]
    fn every_1m_entry_has_a_matching_fallback_family() {
        let catalog = fallback_catalog();
        for versioned in CONTEXT_1M_MODELS {
            let family = versioned.split('-').next().unwrap();
            let entry = catalog
                .iter()
                .find(|e| e.id == family)
                .unwrap_or_else(|| panic!("no fallback_catalog entry for family {family}"));
            assert_eq!(
                entry.context_length,
                Some(1_000_000),
                "family {family} is advertised at a different width than {versioned}"
            );
        }
    }

    #[test]
    fn accessor_resolves_aliases_without_discovery() {
        // The end-to-end path for a Keychain/Bedrock user on `--model opus`.
        assert_eq!(context_window_for("opus"), ModelWindow::Sized(1_000_000));
        assert_eq!(context_window_for("haiku"), ModelWindow::Sized(200_000));
    }

    #[test]
    fn accessor_returns_none_for_non_models() {
        // "<synthetic>" is a real tag Claude Code writes on its own notices;
        // callers must skip rather than default, or a 1M session collapses.
        assert_eq!(context_window_for("<synthetic>"), ModelWindow::NotAModel);
        // Not recognised, but not positively a non-model either — usage must
        // keep counting.
        assert_eq!(context_window_for(""), ModelWindow::UnknownWidth);
    }

    #[test]
    fn accessor_sizes_unknown_claude_ids_from_the_static_table() {
        // Anything shaped like a model id gets a size (never `None`), but the
        // static table only knows versions that existed when it was written,
        // so a future release conservatively reads 200k until discovery — or
        // a table refresh — catches up.
        assert_eq!(
            context_window_for("claude-sonnet-9"),
            ModelWindow::Sized(200_000)
        );
        assert_eq!(
            context_window_for("claude-future-1"),
            ModelWindow::Sized(200_000)
        );
    }

    #[test]
    fn ties_resolve_deterministically() {
        // Same family, same timestamp: the winner must not depend on input
        // order. Ordering by id breaks the tie both ways.
        let a = caps(
            "claude-sonnet-5",
            "2026-06-29T00:00:00Z",
            1_000_000,
            128_000,
            &[],
        );
        let b = caps(
            "claude-sonnet-6",
            "2026-06-29T00:00:00Z",
            200_000,
            64_000,
            &[],
        );
        let forward = advertised_from(&[a.clone(), b.clone()]);
        let reverse = advertised_from(&[b, a]);
        assert_eq!(forward, reverse);
    }

    #[test]
    fn fallback_catalog_agrees_with_discovery_on_the_live_list() {
        // Both paths must offer the same families with the same caps, so an
        // offline runtime is not quietly different from an online one.
        let discovered: Vec<_> = advertised_from(&live_catalog())
            .into_iter()
            .filter(|m| m.family.as_deref() == Some(m.id.as_str()))
            .map(|mut m| {
                m.version = None;
                m.resolves_to = None;
                m
            })
            .collect();
        assert_eq!(discovered, fallback_catalog());
    }

    // --- effort parsing ---

    #[test]
    fn efforts_parsed_in_canonical_order() {
        let effort = serde_json::json!({
            "supported": true,
            "max": {"supported": true},
            "low": {"supported": true},
            "high": {"supported": true},
            "medium": {"supported": false},
        });
        assert_eq!(efforts_from(Some(&effort)), vec!["low", "high", "max"]);
    }

    #[test]
    fn efforts_empty_when_unsupported_or_absent() {
        let unsupported = serde_json::json!({"supported": false, "low": {"supported": true}});
        assert!(efforts_from(Some(&unsupported)).is_empty());
        assert!(efforts_from(None).is_empty());
    }

    #[test]
    fn api_model_maps_to_caps() {
        let raw = serde_json::json!({
            "type": "model",
            "id": "claude-sonnet-5",
            "display_name": "Claude Sonnet 5",
            "created_at": "2026-06-29T00:00:00Z",
            "max_input_tokens": 1_000_000,
            "max_tokens": 128_000,
            "capabilities": {
                "image_input": {"supported": true},
                "effort": {
                    "supported": true,
                    "low": {"supported": true},
                    "medium": {"supported": true},
                    "high": {"supported": true},
                    "xhigh": {"supported": true},
                    "max": {"supported": true}
                }
            }
        });
        let parsed: ApiModel = serde_json::from_value(raw).expect("parses");
        let caps = ModelCaps::from(parsed);
        assert_eq!(caps.id, "claude-sonnet-5");
        assert_eq!(caps.context_length, Some(1_000_000));
        assert_eq!(caps.output_limit, Some(128_000));
        assert_eq!(caps.efforts, vec!["low", "medium", "high", "xhigh", "max"]);
    }

    #[test]
    fn unknown_capability_keys_do_not_break_parsing() {
        // The capability tree grows independently of us.
        let raw = serde_json::json!({
            "id": "claude-sonnet-5",
            "max_input_tokens": 1_000_000,
            "capabilities": {"brand_new_thing": {"supported": true}},
            "brand_new_top_level": 42
        });
        let parsed: ApiModel = serde_json::from_value(raw).expect("tolerates unknown fields");
        assert_eq!(ModelCaps::from(parsed).context_length, Some(1_000_000));
    }

    // --- global accessors (no network, no credentials) ---

    #[test]
    fn accessors_fall_back_when_discovery_never_ran() {
        // A local caller without an installed catalog uses static sizing.
        assert_eq!(
            context_window_for("claude-sonnet-5"),
            ModelWindow::Sized(1_000_000)
        );
        assert_eq!(
            context_window_for("claude-haiku-4-5-20251001"),
            ModelWindow::Sized(200_000)
        );
        assert!(!fallback_catalog().is_empty());
    }
}
