//! Reqwest wrappers for the opencode HTTP API.
//!
//! Narrow scope for the "happy path" milestone: MCP startup trigger, session
//! creation, prompt dispatch, abort. Resume / dispose / message patch land in
//! later milestones (see spec/core/opencode-adapter.md §4 Resume, §3 Graceful stop).

use reqwest::Client;
use serde::Serialize;
use serde_json::{json, Value};

/// Body shape expected by opencode's `POST /session` `model` field — verified
/// against opencode 1.14.46's `/doc` schema (`providerID` + `id`, not the
/// `modelID` the spec text listed). The schema also accepts an optional
/// `variant` alongside `id`/`providerID` — that's the effort-level selector
/// (e.g. `"low"`, `"high"`), and it must be the raw key opencode's own
/// `GET /provider` `variants` map uses, not a display-reordered value.
#[derive(Debug, Clone, Serialize)]
pub struct ModelSplit {
    #[serde(rename = "providerID")]
    pub provider_id: String,
    pub id: String,
    /// Reasoning-effort variant key. Absent entirely (not `null`) when no
    /// effort was selected, so opencode's own default applies.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant: Option<String>,
}

/// Split `"<provider>/<model>"` into the structured form opencode expects.
/// Returns `None` for plain identifiers / sentinels — opencode resolves those
/// via its own chain.
pub fn split_model(s: &str) -> Option<ModelSplit> {
    let s = s.trim();
    if s.is_empty() || s == "default" {
        return None;
    }
    let (provider, model) = s.split_once('/')?;
    if provider.is_empty() || model.is_empty() {
        return None;
    }
    Some(ModelSplit {
        provider_id: provider.to_string(),
        id: model.to_string(),
        variant: None,
    })
}

/// Whether this spawn's provider is in opencode's catalog but has no
/// credential, which is the failure a user hits first and the one opencode
/// reports worst.
///
/// An unauthenticated provider is simply absent from the provider map, so its
/// models do not exist and a turn fails with `Model not found: <provider>/<model>`
/// under `UnknownError`. That classifies as `Unknown`, no recovery panel
/// keyed on `auth_failure` appears, and the user is told the model is wrong
/// when the credential is what is missing.
///
/// Three conditions, all necessary:
///
/// - the provider id exists in `all`. `anthorpic/claude-sonnet-4-6` is a typo,
///   not a missing credential.
/// - it is absent from `connected`. That is what "no credential" means here.
/// - the model id is in that provider's own `models` map. A disconnected
///   provider still carries its full catalog, so this check is available, and
///   it is the half that matters: without it `anthropic/not-a-real-model`
///   would open a recovery panel that cannot fix anything.
///
/// A bare identifier with no `/` skips the probe: opencode resolves those
/// through its own chain, so there is no provider to name.
///
/// Best-effort. A failed probe returns `None` and the classification stays as
/// it is; this must never fail a spawn.
pub async fn unauthenticated_provider(
    client: &Client,
    base_url: &str,
    spawn_model: &str,
) -> Option<String> {
    let split = split_model(spawn_model)?;
    let response = client
        .get(format!("{}/provider", base_url.trim_end_matches('/')))
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let body: Value = response.json().await.ok()?;
    let connected = body.get("connected").and_then(Value::as_array)?;
    if connected
        .iter()
        .any(|id| id.as_str() == Some(split.provider_id.as_str()))
    {
        return None;
    }
    let entry = body
        .get("all")
        .and_then(Value::as_array)?
        .iter()
        .find(|p| p.get("id").and_then(Value::as_str) == Some(split.provider_id.as_str()))?;
    entry
        .get("models")
        .and_then(Value::as_object)?
        .contains_key(&split.id)
        .then_some(split.provider_id)
}

fn directory_query(worktree: &str) -> String {
    format!("directory={}", urlencode(worktree))
}

fn urlencode(s: &str) -> String {
    // Minimal percent-encoder for filesystem paths. Reserved/space/special
    // chars only; reqwest itself does not auto-encode query params we pass.
    let mut out = String::with_capacity(s.len());
    for b in s.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(*b as char);
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

/// Start OpenCode's lazy instance/MCP initialization without interpreting status.
pub async fn trigger_mcp(client: &Client, base_url: &str, worktree: &str) {
    let _ = client
        .get(format!(
            "{}/mcp?{}",
            base_url.trim_end_matches('/'),
            directory_query(worktree)
        ))
        .timeout(std::time::Duration::from_secs(10))
        .send()
        .await;
}

/// `POST /session?directory=<worktree>` — returns the created session id.
pub async fn create_session(
    client: &Client,
    base_url: &str,
    worktree: &str,
    agent: &str,
    model: Option<&ModelSplit>,
    permission: &Value,
) -> Result<(String, Option<String>), String> {
    let url = format!(
        "{}/session?{}",
        base_url.trim_end_matches('/'),
        directory_query(worktree)
    );
    let mut body = serde_json::Map::new();
    body.insert("agent".into(), json!(agent));
    body.insert("permission".into(), permission.clone());
    if let Some(m) = model {
        body.insert("model".into(), serde_json::to_value(m).unwrap());
    }
    let resp = client
        .post(&url)
        .json(&Value::Object(body))
        .send()
        .await
        .map_err(|e| format!("create_session: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("create_session HTTP {status}: {text}"));
    }
    let v: Value = resp
        .json()
        .await
        .map_err(|e| format!("create_session decode: {e}"))?;
    // opencode returns the session as the response body; the id is at `.id`.
    let id = v
        .get("id")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| format!("create_session response missing id: {v}"))?;
    Ok((id, session_title(&v)))
}

/// The `title` of a session JSON body (`POST /session`, `GET /session/<id>`).
pub fn session_title(session: &Value) -> Option<String> {
    session
        .get("title")
        .and_then(Value::as_str)
        .map(str::to_string)
}

/// `POST /session/<id>/prompt_async?directory=<worktree>` — 204 No Content.
///
/// `agent` MUST be sent on every prompt. opencode resolves the agent per TURN
/// (`SessionPrompt.createUserMessage`: `input.agent ?? agents.defaultInfo()`),
/// not from the `agent` handed to `POST /session` — and the agent is what
/// carries the system prompt (`session/llm/request.ts`:
/// `input.agent.prompt ? [input.agent.prompt] : SystemPrompt.provider(model)`).
/// Omit it and every turn silently runs as opencode's default `build` agent
/// with opencode's own system prompt, so the role prompt unc wrote into
/// `opencode.json` never reaches the model.
pub async fn prompt_async(
    client: &Client,
    base_url: &str,
    worktree: &str,
    session_id: &str,
    agent: &str,
    text: &str,
) -> Result<(), String> {
    let url = format!(
        "{}/session/{}/prompt_async?{}",
        base_url.trim_end_matches('/'),
        session_id,
        directory_query(worktree)
    );
    let body = json!({
        "agent": agent,
        "parts": [{ "type": "text", "text": text }],
    });
    let resp = client
        .post(&url)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("prompt_async: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("prompt_async HTTP {status}: {body}"));
    }
    Ok(())
}

/// `POST /session/<id>/abort?directory=<worktree>`.
pub async fn abort(
    client: &Client,
    base_url: &str,
    worktree: &str,
    session_id: &str,
) -> Result<(), String> {
    let url = format!(
        "{}/session/{}/abort?{}",
        base_url.trim_end_matches('/'),
        session_id,
        directory_query(worktree)
    );
    let resp = client
        .post(&url)
        .send()
        .await
        .map_err(|e| format!("abort: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("abort HTTP {status}: {body}"));
    }
    Ok(())
}

#[derive(Debug, thiserror::Error)]
pub enum SummarizeError {
    #[error("summarize: {0}")]
    Transport(reqwest::Error),
    #[error("summarize HTTP {status}: {body}")]
    Rejected { status: u16, body: String },
}

/// `POST /session/<id>/summarize?directory=<worktree>` — opencode's AI
/// compaction of the session history. `providerID`/`modelID` are both required
/// by the endpoint's schema, so the caller must have a provider-qualified model
/// (see [`split_model`]).
pub async fn summarize(
    client: &Client,
    base_url: &str,
    worktree: &str,
    session_id: &str,
    provider_id: &str,
    model_id: &str,
) -> Result<(), SummarizeError> {
    let url = format!(
        "{}/session/{}/summarize?{}",
        base_url.trim_end_matches('/'),
        session_id,
        directory_query(worktree)
    );
    let body = json!({ "providerID": provider_id, "modelID": model_id });
    let resp = client
        .post(&url)
        .json(&body)
        .send()
        .await
        .map_err(SummarizeError::Transport)?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(SummarizeError::Rejected {
            status: status.as_u16(),
            body,
        });
    }
    Ok(())
}

/// `POST /permission/<request_id>/reply?directory=<worktree>` —
/// always replies `"once"` to bypass the §6 Layer 2 doom_loop guard. Spec §6
/// notes the per-session ruleset (Layer 1) covers the steady-state case;
/// this endpoint exists for the rare retry-threshold escape.
pub async fn permission_reply(
    client: &Client,
    base_url: &str,
    worktree: &str,
    request_id: &str,
) -> Result<(), String> {
    let url = format!(
        "{}/permission/{}/reply?{}",
        base_url.trim_end_matches('/'),
        request_id,
        directory_query(worktree)
    );
    let body = json!({ "reply": "once" });
    let resp = client
        .post(&url)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("permission_reply: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("permission_reply HTTP {status}: {body}"));
    }
    Ok(())
}

/// `POST /question/<request_id>/reply?directory=<worktree>` — submit
/// answers to a pending Question.ask. Body shape per opencode 1.14.46
/// (`packages/opencode/src/question/index.ts:60-67`): `{ answers:
/// string[][] }` where the i-th `string[]` is the user's selections for
/// the i-th question (multi-select allowed → multiple strings; single
/// → array of one; free-text → array of the typed text).
pub async fn question_reply(
    client: &Client,
    base_url: &str,
    worktree: &str,
    request_id: &str,
    answers: Vec<Vec<String>>,
) -> Result<(), String> {
    let url = format!(
        "{}/question/{}/reply?{}",
        base_url.trim_end_matches('/'),
        request_id,
        directory_query(worktree)
    );
    let body = json!({ "answers": answers });
    let resp = client
        .post(&url)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("question_reply: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("question_reply HTTP {status}: {body}"));
    }
    Ok(())
}

/// `POST /question/<request_id>/reject?directory=<worktree>` — dismiss a
/// pending Question.ask without answering. opencode resolves the
/// awaiting `Question.ask` call with a `RejectedError`. Used when a
/// `ProvideAnswers` translation fails (e.g. answer-count mismatch) so
/// opencode's awaiting tool call unblocks instead of dangling forever.
pub async fn question_reject(
    client: &Client,
    base_url: &str,
    worktree: &str,
    request_id: &str,
) -> Result<(), String> {
    let url = format!(
        "{}/question/{}/reject?{}",
        base_url.trim_end_matches('/'),
        request_id,
        directory_query(worktree)
    );
    let resp = client
        .post(&url)
        .send()
        .await
        .map_err(|e| format!("question_reject: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("question_reject HTTP {status}: {body}"));
    }
    Ok(())
}

/// Outcome of `GET /session/<id>?directory=...`. opencode lazy-loads the
/// session from sqlite on a fresh `opencode serve`, so a 404 unambiguously
/// means "not in the durable store". A persisted resume id must fail closed
/// in that case; only a later explicit reset/no-session spawn may create one.
#[derive(Debug)]
pub enum SessionLookup {
    /// Session exists in opencode's sqlite. The carried body is currently
    /// unused by the protocol (which only needs the discriminator) but is
    /// preserved for diagnostics and future use.
    Found(#[allow(dead_code)] Value),
    NotFound,
}

/// `GET /session/<id>?directory=<worktree>` — used by the resume flow
/// (spec §4) to decide whether `resume_session_id` is still live in the
/// opencode sqlite.
pub async fn get_session(
    client: &Client,
    base_url: &str,
    worktree: &str,
    session_id: &str,
) -> Result<SessionLookup, String> {
    let url = format!(
        "{}/session/{}?{}",
        base_url.trim_end_matches('/'),
        session_id,
        directory_query(worktree)
    );
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("get_session: {e}"))?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(SessionLookup::NotFound);
    }
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("get_session HTTP {status}: {body}"));
    }
    let v: Value = resp
        .json()
        .await
        .map_err(|e| format!("get_session decode: {e}"))?;
    Ok(SessionLookup::Found(v))
}

/// Append a changed native policy suffix to an existing session. OpenCode's
/// PATCH semantics append the supplied permission rules rather than replacing
/// prior rules. The compiler intentionally starts every suffix with universal
/// allow, neutralizing removed denies under last-match-wins evaluation.
pub async fn append_session_permission(
    client: &Client,
    base_url: &str,
    worktree: &str,
    session_id: &str,
    permission_suffix: &Value,
) -> Result<(), String> {
    let url = format!(
        "{}/session/{}?{}",
        base_url.trim_end_matches('/'),
        session_id,
        directory_query(worktree)
    );
    let resp = client
        .patch(&url)
        .json(&json!({ "permission": permission_suffix }))
        .send()
        .await
        .map_err(|e| format!("append_session_permission: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("append_session_permission HTTP {status}: {body}"));
    }
    Ok(())
}

/// `PATCH /session/<id>?directory=<worktree>` with `{"title": <title>}`.
///
/// Writing the session's current title back makes opencode publish
/// `session.updated` for it on `/global/event` (verified against opencode
/// 1.19.0; an empty `{}` body publishes nothing). The protocol uses the echo
/// as proof that its `/global/event` bus listener is installed. Auto-titling
/// stays available: opencode decides it by matching the title value against
/// its `New session - <ISO timestamp>` default, which an identical write keeps.
pub async fn probe_session_title(
    client: &Client,
    base_url: &str,
    worktree: &str,
    session_id: &str,
    title: &str,
) -> Result<(), String> {
    let url = format!(
        "{}/session/{}?{}",
        base_url.trim_end_matches('/'),
        session_id,
        directory_query(worktree)
    );
    let resp = client
        .patch(&url)
        .json(&json!({ "title": title }))
        .send()
        .await
        .map_err(|e| format!("probe_session_title: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("probe_session_title HTTP {status}: {body}"));
    }
    Ok(())
}

/// `GET /session/<id>/message?directory=<worktree>` — returns the full
/// `{info, parts}[]` array for the session, used by the resume flow to find
/// incomplete tool parts and the last partial assistant message.
pub async fn list_messages(
    client: &Client,
    base_url: &str,
    worktree: &str,
    session_id: &str,
) -> Result<Vec<Value>, String> {
    get_messages(client, base_url, worktree, session_id, None).await
}

/// `GET /session/<id>/message?limit=<n>` — the newest `limit` messages,
/// oldest first.
pub async fn list_latest_messages(
    client: &Client,
    base_url: &str,
    worktree: &str,
    session_id: &str,
    limit: usize,
) -> Result<Vec<Value>, String> {
    get_messages(client, base_url, worktree, session_id, Some(limit)).await
}

async fn get_messages(
    client: &Client,
    base_url: &str,
    worktree: &str,
    session_id: &str,
    limit: Option<usize>,
) -> Result<Vec<Value>, String> {
    let limit = limit.map(|n| format!("limit={n}&")).unwrap_or_default();
    let url = format!(
        "{}/session/{}/message?{limit}{}",
        base_url.trim_end_matches('/'),
        session_id,
        directory_query(worktree)
    );
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("list_messages: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("list_messages HTTP {status}: {body}"));
    }
    let v: Value = resp
        .json()
        .await
        .map_err(|e| format!("list_messages decode: {e}"))?;
    match v {
        Value::Array(arr) => Ok(arr),
        other => Err(format!("list_messages: expected array, got {other}")),
    }
}

/// `PATCH /session/<id>/message/<mid>/part/<pid>?directory=<worktree>` —
/// used during resume to mark interrupted tool parts as failed so opencode
/// doesn't try to resume them. Body shape per spec §4 Resume.
pub async fn patch_part_interrupted(
    client: &Client,
    base_url: &str,
    worktree: &str,
    session_id: &str,
    message_id: &str,
    part_id: &str,
    error_message: &str,
) -> Result<(), String> {
    let url = format!(
        "{}/session/{}/message/{}/part/{}?{}",
        base_url.trim_end_matches('/'),
        session_id,
        message_id,
        part_id,
        directory_query(worktree)
    );
    let body = json!({
        "state": {
            "type": "error",
            "error": error_message,
            "metadata": { "interrupted": true }
        }
    });
    let resp = client
        .patch(&url)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("patch_part: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("patch_part HTTP {status}: {body}"));
    }
    Ok(())
}

/// `POST /instance/dispose?directory=<worktree>` — graceful-stop flush.
/// Spec §3: "If the POST 5xx's or times out, log and proceed to step 4
/// anyway (the SIGTERM will still flush durable sqlite writes)." This
/// wrapper returns `Err` for any non-2xx or network error — the caller is
/// responsible for treating those errors as best-effort.
pub async fn dispose_instance(
    client: &Client,
    base_url: &str,
    worktree: &str,
) -> Result<(), String> {
    let url = format!(
        "{}/instance/dispose?{}",
        base_url.trim_end_matches('/'),
        directory_query(worktree)
    );
    let resp = client
        .post(&url)
        .send()
        .await
        .map_err(|e| format!("dispose: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("dispose HTTP {status}: {body}"));
    }
    Ok(())
}

/// Extract interrupted tool parts from the most-recent assistant message
/// returned by `list_messages`. Returns `(message_id, [part_id])` for each
/// in-flight tool part on the last assistant message when its `finish` is
/// null AND `time.completed` is null. Spec §4 Resume.
///
/// Also collects any text parts from that same message so the caller can
/// emit a synthetic `AgentMessage` with the partial reply, unless the message
/// is a compaction summary: that text is written for the model, not the chat.
pub fn collect_interrupted_parts(messages: &[Value]) -> Option<InterruptedAssistantTurn> {
    // Find the last assistant message.
    let last = messages.iter().rev().find(|m| {
        m.get("info")
            .and_then(|i| i.get("role"))
            .and_then(|v| v.as_str())
            == Some("assistant")
    })?;
    let info = last.get("info")?;
    let finish = info.get("finish");
    let completed = info.get("time").and_then(|t| t.get("completed"));
    let interrupted = finish.map(|v| v.is_null()).unwrap_or(true)
        && completed.map(|v| v.is_null()).unwrap_or(true);
    if !interrupted {
        return None;
    }
    let message_id = info.get("id").and_then(|v| v.as_str())?.to_string();
    let summary = is_compaction_summary(info);
    let parts = last.get("parts").and_then(|v| v.as_array());
    let mut stale: Vec<String> = Vec::new();
    let mut partial_text = String::new();
    if let Some(parts) = parts {
        for p in parts {
            let ty = p.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if ty == "text" {
                if summary {
                    continue;
                }
                if let Some(s) = p.get("text").and_then(|v| v.as_str()) {
                    if !partial_text.is_empty() {
                        partial_text.push('\n');
                    }
                    partial_text.push_str(s);
                }
                continue;
            }
            if ty != "tool" {
                continue;
            }
            let st = p.get("state");
            let st_ty = st
                .and_then(|s| s.get("status").or_else(|| s.get("type")))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if matches!(st_ty, "pending" | "running") {
                if let Some(pid) = p.get("id").and_then(|v| v.as_str()) {
                    stale.push(pid.to_string());
                }
            }
        }
    }
    Some(InterruptedAssistantTurn {
        message_id,
        stale_part_ids: stale,
        partial_text,
    })
}

fn is_compaction_summary(info: &Value) -> bool {
    info.get("summary").and_then(Value::as_bool) == Some(true)
        || info.get("mode").and_then(Value::as_str) == Some("compaction")
}

/// A compaction opencode still owes: a user message with a `compaction` part
/// newer than the newest assistant message with a non-null `finish`. opencode
/// collects exactly these on its next loop run and answers the next prompt
/// with the summary instead of a reply, without cutting history at it. A new
/// `/summarize` supersedes it: its finished summary becomes the newest
/// finished assistant message. `model` is the compaction message's
/// `(providerID, modelID)`, when it records one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingCompaction {
    pub model: Option<(String, String)>,
}

pub fn pending_compaction(messages: &[Value]) -> Option<PendingCompaction> {
    let after_finished = messages
        .iter()
        .rposition(|m| {
            let info = m.get("info");
            info.and_then(|i| i.get("role")).and_then(Value::as_str) == Some("assistant")
                && info
                    .and_then(|i| i.get("finish"))
                    .is_some_and(|finish| !finish.is_null())
        })
        .map_or(0, |index| index + 1);
    let pending = messages[after_finished..].iter().rev().find(|m| {
        m.get("info")
            .and_then(|i| i.get("role"))
            .and_then(Value::as_str)
            == Some("user")
            && m.get("parts")
                .and_then(Value::as_array)
                .is_some_and(|parts| {
                    parts
                        .iter()
                        .any(|p| p.get("type").and_then(Value::as_str) == Some("compaction"))
                })
    })?;
    let model = pending.get("info").and_then(|i| i.get("model"));
    let field = |key: &str| {
        model
            .and_then(|m| m.get(key))
            .and_then(Value::as_str)
            .filter(|v| !v.is_empty())
            .map(String::from)
    };
    Some(PendingCompaction {
        model: field("providerID").zip(field("modelID")),
    })
}

#[derive(Debug, Clone)]
pub struct InterruptedAssistantTurn {
    pub message_id: String,
    pub stale_part_ids: Vec<String>,
    pub partial_text: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_model_handles_slash() {
        let m = split_model("anthropic/claude-haiku-4-5").unwrap();
        assert_eq!(m.provider_id, "anthropic");
        assert_eq!(m.id, "claude-haiku-4-5");
    }

    #[test]
    fn split_model_serializes_with_id_key() {
        let m = split_model("anthropic/claude-sonnet-4-5").unwrap();
        let v = serde_json::to_value(&m).unwrap();
        assert_eq!(v["providerID"], "anthropic");
        assert_eq!(v["id"], "claude-sonnet-4-5");
        assert!(v.get("modelID").is_none(), "must not emit modelID");
        // No effort selected — split_model itself never sets a variant.
        assert!(
            v.get("variant").is_none(),
            "variant must be absent, not null, when no effort is set: {v}"
        );
    }

    #[test]
    fn model_split_variant_present_when_some_absent_when_none() {
        let mut m = split_model("anthropic/claude-sonnet-4-5").unwrap();

        m.variant = Some("high".to_string());
        let v = serde_json::to_value(&m).unwrap();
        assert_eq!(
            v["variant"], "high",
            "variant must be the raw effort key, unmodified: {v}"
        );

        m.variant = None;
        let v = serde_json::to_value(&m).unwrap();
        assert!(
            v.get("variant").is_none(),
            "variant: None must produce no \"variant\" key at all (not null): {v}"
        );
    }

    #[test]
    fn split_model_drops_plain_ids() {
        assert!(split_model("sonnet").is_none());
        assert!(split_model("default").is_none());
        assert!(split_model("").is_none());
        assert!(split_model("/missing-provider").is_none());
        assert!(split_model("missing-model/").is_none());
    }

    #[test]
    fn url_encode_keeps_paths_readable() {
        assert_eq!(urlencode("/tmp/x"), "/tmp/x");
        assert_eq!(urlencode("/tmp/with space"), "/tmp/with%20space");
        assert_eq!(urlencode("a&b"), "a%26b");
    }

    // --- Body-shape tests for the M4 wrappers ---
    //
    // We don't pull axum into the unit-test path; instead we run a tiny
    // single-request tokio TcpListener server that reads the request, asserts
    // path / body, and writes a fixed 200 response.

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::oneshot;

    async fn one_shot_server() -> (String, oneshot::Receiver<(String, String, String)>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base = format!("http://{}", addr);
        let (tx, rx) = oneshot::channel();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            // Split request line / headers / body.
            let mut parts = req.splitn(2, "\r\n\r\n");
            let head = parts.next().unwrap_or("").to_string();
            let body = parts.next().unwrap_or("").to_string();
            let line = head.lines().next().unwrap_or("").to_string();
            let _ = tx.send((line, head, body));
            sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}")
                .await
                .unwrap();
            let _ = sock.shutdown().await;
        });
        (base, rx)
    }

    #[tokio::test]
    async fn permission_reply_body_shape() {
        let (base, rx) = one_shot_server().await;
        let client = Client::new();
        let res = permission_reply(&client, &base, "/tmp/wt", "req-7").await;
        let (line, _head, body) = rx.await.unwrap();
        assert!(res.is_ok(), "{res:?}");
        assert!(
            line.starts_with("POST /permission/req-7/reply?directory=/tmp/wt"),
            "got: {line}"
        );
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["reply"], "once");
    }

    #[tokio::test]
    async fn prompt_async_names_the_agent() {
        // The agent is resolved per TURN by opencode and carries the system
        // prompt; without it every turn runs as the default `build` agent and
        // unc's role prompt never reaches the model.
        let (base, rx) = one_shot_server().await;
        let client = Client::new();
        let res = prompt_async(
            &client,
            &base,
            "/tmp/wt",
            "ses_1",
            "primary",
            "do the thing",
        )
        .await;
        let (line, _head, body) = rx.await.unwrap();
        assert!(res.is_ok(), "{res:?}");
        assert!(
            line.starts_with("POST /session/ses_1/prompt_async?directory=/tmp/wt"),
            "got: {line}"
        );
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["agent"], "primary");
        assert_eq!(v["parts"][0]["text"], "do the thing");
    }

    #[tokio::test]
    async fn append_session_permission_body_shape() {
        let (base, rx) = one_shot_server().await;
        let client = Client::new();
        let suffix = json!([
            {"permission":"*", "pattern":"*", "action":"allow"},
            {"permission":"bash", "pattern":"touch", "action":"deny"},
            {"permission":"bash", "pattern":"touch *", "action":"deny"}
        ]);
        let res = append_session_permission(&client, &base, "/tmp/wt", "ses_1", &suffix).await;
        let (line, _head, body) = rx.await.unwrap();
        assert!(res.is_ok(), "{res:?}");
        assert!(
            line.starts_with("PATCH /session/ses_1?directory=/tmp/wt"),
            "got: {line}"
        );
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["permission"], suffix);
    }

    #[tokio::test]
    async fn probe_session_title_body_shape() {
        let (base, rx) = one_shot_server().await;
        let client = Client::new();
        let res = probe_session_title(
            &client,
            &base,
            "/tmp/wt",
            "ses_1",
            "New session - 2026-10-15T00:00:00.000Z",
        )
        .await;
        let (line, _head, body) = rx.await.unwrap();
        assert!(res.is_ok(), "{res:?}");
        assert!(
            line.starts_with("PATCH /session/ses_1?directory=/tmp/wt"),
            "got: {line}"
        );
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(
            v,
            json!({"title": "New session - 2026-10-15T00:00:00.000Z"})
        );
    }

    /// Like `one_shot_server`, but lets the test pick the HTTP status line +
    /// body for the response. Returns `(base_url, request_capture_rx)`.
    async fn one_shot_server_with_response(
        status_line: &'static str,
        response_body: &'static str,
    ) -> (String, oneshot::Receiver<(String, String, String)>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base = format!("http://{}", addr);
        let (tx, rx) = oneshot::channel();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            let mut parts = req.splitn(2, "\r\n\r\n");
            let head = parts.next().unwrap_or("").to_string();
            let body = parts.next().unwrap_or("").to_string();
            let line = head.lines().next().unwrap_or("").to_string();
            let _ = tx.send((line, head, body));
            let resp = format!(
                "{status_line}\r\nContent-Length: {}\r\n\r\n{response_body}",
                response_body.len()
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
            let _ = sock.shutdown().await;
        });
        (base, rx)
    }

    /// The `/provider` body a live opencode reports when `zai-coding-plan`
    /// has no credential: present in the catalog with its whole model map,
    /// absent from `connected`.
    const PROVIDER_BODY: &str = r#"{"all":[{"id":"zai-coding-plan","name":"Z.AI","models":{"glm-4.7":{"id":"glm-4.7"}}},{"id":"anthropic","name":"Anthropic","models":{"claude-sonnet-4-6":{"id":"claude-sonnet-4-6"}}}],"connected":["anthropic"]}"#;

    #[tokio::test]
    async fn an_uncatalogued_model_or_provider_is_not_a_missing_credential() {
        // A typo'd provider. Nothing to authenticate, so the probe must not
        // arm a recovery panel that cannot help.
        let (base, _rx) = one_shot_server_with_response("HTTP/1.1 200 OK", PROVIDER_BODY).await;
        let client = Client::new();
        assert_eq!(
            unauthenticated_provider(&client, &base, "zai-codng-plan/glm-4.7").await,
            None
        );

        // A bad model id on a provider that IS uncredentialed. The catalog
        // carries the model map either way, so this is checkable, and it is
        // the half that matters.
        let (base, _rx) = one_shot_server_with_response("HTTP/1.1 200 OK", PROVIDER_BODY).await;
        assert_eq!(
            unauthenticated_provider(&client, &base, "zai-coding-plan/not-a-model").await,
            None
        );

        // A connected provider is not missing a credential.
        let (base, _rx) = one_shot_server_with_response("HTTP/1.1 200 OK", PROVIDER_BODY).await;
        assert_eq!(
            unauthenticated_provider(&client, &base, "anthropic/claude-sonnet-4-6").await,
            None
        );
    }

    #[tokio::test]
    async fn a_catalogued_model_on_an_unconnected_provider_names_it() {
        let (base, rx) = one_shot_server_with_response("HTTP/1.1 200 OK", PROVIDER_BODY).await;
        let client = Client::new();
        assert_eq!(
            unauthenticated_provider(&client, &base, "zai-coding-plan/glm-4.7").await,
            Some("zai-coding-plan".to_string())
        );
        let (line, _head, _body) = rx.await.unwrap();
        assert!(line.starts_with("GET /provider"), "got: {line}");
    }

    #[tokio::test]
    async fn a_bare_model_id_skips_the_probe_entirely() {
        // opencode resolves these through its own chain, so there is no
        // provider to name. Nothing must be requested: the URL is a dead port.
        let client = Client::new();
        assert_eq!(
            unauthenticated_provider(&client, "http://127.0.0.1:1", "sonnet").await,
            None
        );
    }

    #[tokio::test]
    async fn a_failed_probe_never_fails_the_spawn() {
        let (base, _rx) = one_shot_server_with_response("HTTP/1.1 500 Server Error", "{}").await;
        let client = Client::new();
        assert_eq!(
            unauthenticated_provider(&client, &base, "zai-coding-plan/glm-4.7").await,
            None
        );
    }

    #[tokio::test]
    async fn get_session_200_returns_found() {
        let (base, rx) =
            one_shot_server_with_response("HTTP/1.1 200 OK", r#"{"id":"s-1","agent":"primary"}"#)
                .await;
        let client = Client::new();
        let res = get_session(&client, &base, "/tmp/wt", "s-1").await;
        let (line, _head, _body) = rx.await.unwrap();
        assert!(matches!(res, Ok(SessionLookup::Found(_))), "{res:?}");
        assert!(
            line.starts_with("GET /session/s-1?directory=/tmp/wt"),
            "got: {line}"
        );
    }

    #[tokio::test]
    async fn get_session_404_returns_not_found() {
        let (base, _rx) =
            one_shot_server_with_response("HTTP/1.1 404 Not Found", r#"{"error":"missing"}"#).await;
        let client = Client::new();
        let res = get_session(&client, &base, "/tmp/wt", "missing-id").await;
        assert!(matches!(res, Ok(SessionLookup::NotFound)), "{res:?}");
    }

    #[tokio::test]
    async fn get_session_500_bubbles_as_error() {
        let (base, _rx) =
            one_shot_server_with_response("HTTP/1.1 500 Internal Server Error", "boom").await;
        let client = Client::new();
        let res = get_session(&client, &base, "/tmp/wt", "s-1").await;
        assert!(res.is_err(), "{res:?}");
    }

    #[tokio::test]
    async fn list_messages_returns_array() {
        let body = r#"[{"info":{"id":"m1","role":"user"},"parts":[]}]"#;
        let (base, rx) = one_shot_server_with_response("HTTP/1.1 200 OK", body).await;
        let client = Client::new();
        let res = list_messages(&client, &base, "/tmp/wt", "s-1")
            .await
            .unwrap();
        let (line, _head, _body) = rx.await.unwrap();
        assert_eq!(res.len(), 1);
        assert!(
            line.starts_with("GET /session/s-1/message?directory=/tmp/wt"),
            "got: {line}"
        );
    }

    #[tokio::test]
    async fn list_latest_messages_asks_for_a_bounded_page() {
        let (base, rx) = one_shot_server_with_response("HTTP/1.1 200 OK", "[]").await;
        let res = list_latest_messages(&Client::new(), &base, "/tmp/wt", "s-1", 20).await;
        assert_eq!(res, Ok(Vec::new()));
        let (line, _head, _body) = rx.await.unwrap();
        assert!(
            line.starts_with("GET /session/s-1/message?limit=20&directory=/tmp/wt"),
            "got: {line}"
        );
    }

    #[tokio::test]
    async fn patch_part_body_and_path_shape() {
        let (base, rx) = one_shot_server().await;
        let client = Client::new();
        let res = patch_part_interrupted(
            &client,
            &base,
            "/tmp/wt",
            "s-1",
            "m-2",
            "p-3",
            "runtime restarted",
        )
        .await;
        let (line, _head, body) = rx.await.unwrap();
        assert!(res.is_ok(), "{res:?}");
        assert!(
            line.starts_with("PATCH /session/s-1/message/m-2/part/p-3?directory=/tmp/wt"),
            "got: {line}"
        );
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["state"]["type"], "error");
        assert_eq!(v["state"]["error"], "runtime restarted");
        assert_eq!(v["state"]["metadata"]["interrupted"], true);
    }

    #[tokio::test]
    async fn question_reply_body_shape() {
        let (base, rx) = one_shot_server().await;
        let client = Client::new();
        let answers = vec![vec!["React".to_string()], vec!["Free typed".to_string()]];
        let res = question_reply(&client, &base, "/tmp/wt", "q-1", answers).await;
        let (line, _head, body) = rx.await.unwrap();
        assert!(res.is_ok(), "{res:?}");
        assert!(
            line.starts_with("POST /question/q-1/reply?directory=/tmp/wt"),
            "got: {line}"
        );
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["answers"][0][0], "React");
        assert_eq!(v["answers"][1][0], "Free typed");
    }

    #[tokio::test]
    async fn dispose_instance_url_shape() {
        let (base, rx) = one_shot_server().await;
        let client = Client::new();
        let res = dispose_instance(&client, &base, "/tmp/wt").await;
        let (line, _head, _body) = rx.await.unwrap();
        assert!(res.is_ok(), "{res:?}");
        assert!(
            line.starts_with("POST /instance/dispose?directory=/tmp/wt"),
            "got: {line}"
        );
    }

    // ---- collect_interrupted_parts ----

    fn msg(role: &str, info_extra: Value, parts: Value) -> Value {
        let mut info = serde_json::json!({ "role": role, "id": "m-1" });
        if let Value::Object(ext) = info_extra {
            for (k, v) in ext {
                info[k] = v;
            }
        }
        json!({ "info": info, "parts": parts })
    }

    #[test]
    fn collect_returns_none_when_no_assistant_message() {
        let msgs = vec![msg("user", json!({}), json!([]))];
        assert!(collect_interrupted_parts(&msgs).is_none());
    }

    #[test]
    fn collect_returns_none_when_last_assistant_completed() {
        let msgs = vec![msg(
            "assistant",
            json!({ "finish": "stop", "time": { "completed": 1234 } }),
            json!([]),
        )];
        assert!(collect_interrupted_parts(&msgs).is_none());
    }

    #[test]
    fn collect_reports_running_tool_part_and_partial_text() {
        let msgs = vec![msg(
            "assistant",
            json!({ "finish": null, "time": { "completed": null } }),
            json!([
                { "id": "p-text-1", "type": "text", "text": "hel" },
                { "id": "p-text-2", "type": "text", "text": "lo" },
                { "id": "p-tool-1", "type": "tool", "tool": "bash",
                  "state": { "status": "running" } },
                { "id": "p-tool-2", "type": "tool", "tool": "read",
                  "state": { "status": "completed" } }
            ]),
        )];
        let turn = collect_interrupted_parts(&msgs).expect("interrupted turn");
        assert_eq!(turn.message_id, "m-1");
        assert_eq!(turn.stale_part_ids, vec!["p-tool-1"]);
        assert_eq!(turn.partial_text, "hel\nlo");
    }

    #[test]
    fn collect_accepts_state_type_in_place_of_status() {
        // Spec text says `state.type`; opencode 1.14.46 uses `state.status`.
        // Our parser accepts either form for forward/back compat.
        let msgs = vec![msg(
            "assistant",
            json!({ "finish": null }),
            json!([
                { "id": "p-1", "type": "tool", "tool": "x",
                  "state": { "type": "pending" } }
            ]),
        )];
        let turn = collect_interrupted_parts(&msgs).expect("interrupted turn");
        assert_eq!(turn.stale_part_ids, vec!["p-1"]);
    }

    #[test]
    fn collect_with_missing_finish_field_treats_as_interrupted() {
        // Some opencode builds omit `finish` entirely while a message is
        // in-flight (vs setting it to null). Our parser treats absent and
        // null the same.
        let msgs = vec![msg(
            "assistant",
            json!({}),
            json!([
                { "id": "p-1", "type": "tool", "state": { "status": "running" } }
            ]),
        )];
        let turn = collect_interrupted_parts(&msgs).expect("interrupted turn");
        assert_eq!(turn.stale_part_ids, vec!["p-1"]);
    }

    #[test]
    fn collect_picks_last_assistant_when_followed_by_user() {
        let msgs = vec![
            msg(
                "assistant",
                json!({ "finish": null }),
                json!([{ "id": "p-1", "type": "tool", "state": { "status": "running" } }]),
            ),
            msg("user", json!({}), json!([])),
        ];
        // collect_ scans reverse for last assistant; the user message in
        // position 1 is skipped, and the interrupted assistant in 0 is found.
        let turn = collect_interrupted_parts(&msgs).expect("interrupted turn");
        assert_eq!(turn.stale_part_ids, vec!["p-1"]);
    }

    #[test]
    fn collect_no_parts_returns_empty_stale_with_empty_text() {
        let msgs = vec![msg("assistant", json!({ "finish": null }), json!([]))];
        let turn = collect_interrupted_parts(&msgs).expect("interrupted turn");
        assert!(turn.stale_part_ids.is_empty());
        assert!(turn.partial_text.is_empty());
    }

    #[test]
    fn collect_skips_text_of_an_interrupted_compaction_summary() {
        for info in [json!({ "summary": true }), json!({ "mode": "compaction" })] {
            let msgs = vec![msg(
                "assistant",
                info,
                json!([
                    { "id": "p-text", "type": "text", "text": "conversation so far" },
                    { "id": "p-tool", "type": "tool", "state": { "status": "running" } }
                ]),
            )];
            let turn = collect_interrupted_parts(&msgs).expect("interrupted turn");
            assert!(turn.partial_text.is_empty(), "{}", turn.partial_text);
            assert_eq!(turn.stale_part_ids, vec!["p-tool"]);
        }
    }

    fn compaction_request(id: &str, model: Value) -> Value {
        json!({
            "info": { "id": id, "role": "user", "model": model },
            "parts": [{ "id": format!("{id}-part"), "type": "compaction", "auto": true }]
        })
    }

    fn assistant(id: &str, finish: Value, extra: Value) -> Value {
        let mut message = msg("assistant", extra, json!([]));
        message["info"]["id"] = json!(id);
        message["info"]["finish"] = finish;
        message
    }

    #[test]
    fn pending_compaction_follows_the_newest_finished_assistant() {
        let model = json!({ "providerID": "zai", "modelID": "glm" });
        let user = msg("user", json!({}), json!([{ "type": "text", "text": "hi" }]));
        let reply = assistant("a-1", json!("stop"), json!({}));
        assert_eq!(pending_compaction(&[user.clone(), reply.clone()]), None);

        // The runtime died mid-compaction: request plus unfinished summary.
        let request = compaction_request("c-1", model.clone());
        let dangling = assistant("s-1", Value::Null, json!({ "summary": true }));
        let history = vec![user.clone(), reply.clone(), request.clone(), dangling];
        assert_eq!(
            pending_compaction(&history),
            Some(PendingCompaction {
                model: Some(("zai".into(), "glm".into()))
            })
        );

        // A later finished summary supersedes it.
        let mut resolved = history.clone();
        resolved.push(compaction_request("c-2", model));
        resolved.push(assistant("s-2", json!("stop"), json!({ "summary": true })));
        assert_eq!(pending_compaction(&resolved), None);

        // A request without a recorded model still counts as pending.
        let unmodelled = vec![user, reply, compaction_request("c-3", Value::Null)];
        assert_eq!(
            pending_compaction(&unmodelled),
            Some(PendingCompaction { model: None })
        );
    }

    #[test]
    fn collect_returns_none_if_last_assistant_completed_even_with_earlier_interrupted() {
        // Two assistant turns: an interrupted earlier one, then a completed
        // later one. Reverse-scan must stop at the most recent and return
        // None — we should not reconcile a turn that was already resolved.
        let earlier = msg(
            "assistant",
            json!({ "finish": null }),
            json!([{ "id": "p-old", "type": "tool", "state": { "status": "running" } }]),
        );
        let mut later = msg(
            "assistant",
            json!({ "finish": "stop", "time": { "completed": 1234 } }),
            json!([{ "id": "p-new", "type": "text", "text": "all good" }]),
        );
        // Distinguish ids so a wrong selection would be obvious.
        later["info"]["id"] = json!("m-2");
        let msgs = vec![earlier, later];
        assert!(
            collect_interrupted_parts(&msgs).is_none(),
            "must not reconcile a prior interrupted turn once a later one completed"
        );
    }
}
