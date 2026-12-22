//! Repository-bound issue and pull/merge request browsing.
use super::{
    routing::{clip_utf8, continuation, number as validate_number, optional_bool, provider_id},
    transport::*,
};
use crate::types::{ForgeCommentKind, ForgeItemListState, GitProviderKind, ProviderOperation};
use chrono::{DateTime, SecondsFormat, Utc};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use std::collections::HashSet;

const LIST_PAGE_SIZE: usize = 50;
const SEARCH_PAGES: usize = 10;
const CONVERSATION_PAGE_SIZE: usize = 100;
const CONVERSATION_ENTRIES: usize = 2000;
const BODY_BYTES: usize = 64 * 1024;
const TEXT_BYTES: usize = 1024 * 1024;

pub(super) async fn execute(t: &Transport, op: ProviderOperation) -> Result<Value> {
    match op {
        ProviderOperation::ListForgeItems {
            recovery_branch,
            expected_repository_id,
            target_kind,
            state,
            query,
            page,
        } => {
            let page = page.unwrap_or(1) as usize;
            if !(1..=MAX_PAGES).contains(&page)
                || query
                    .as_ref()
                    .is_some_and(|query| query.chars().count() > 256)
            {
                return Err(ProviderError::invalid("invalid forge item list options"));
            }
            let bound = t.bind_repository(&expected_repository_id).await?;
            if let Some(head) = recovery_branch {
                if target_kind != ForgeCommentKind::Pr
                    || !matches!(state, ForgeItemListState::All)
                    || query.is_some()
                    || page != 1
                    || head.is_empty()
                {
                    return Err(ProviderError::invalid("invalid PR recovery"));
                }
                return recovery(&bound, &head).await;
            }
            list(&bound, target_kind, state, query.as_deref(), page).await
        }
        ProviderOperation::ReadForgeItem {
            expected_repository_id,
            target_kind,
            number,
            include_conversation,
            allow_confidential,
        } => {
            validate_number(number)?;
            let bound = t.bind_repository(&expected_repository_id).await?;
            read(
                &bound,
                target_kind,
                number,
                include_conversation,
                allow_confidential,
            )
            .await
        }
        _ => unreachable!("only forge item browsing operations route here"),
    }
}

// Only a complete history for this source can establish unique ownership.
async fn recovery(t: &Transport, head: &str) -> Result<Value> {
    let kind = ForgeCommentKind::Pr;
    let github = is_github(t);
    let qualified = format!("{}:{head}", t.owner);
    let mut items = Vec::new();
    let mut seen = HashSet::new();
    let mut previous = None;
    for page in 1..=2 {
        let n = page.to_string();
        let mut params = vec![("state", "all"), ("per_page", "25"), ("page", n.as_str())];
        if github {
            params.extend([
                ("head", qualified.as_str()),
                ("sort", "created"),
                ("direction", "desc"),
            ]);
        } else {
            params.extend([
                ("source_branch", head),
                ("order_by", "created_at"),
                ("sort", "desc"),
            ]);
        }
        let reply = t
            .request(
                Method::GET,
                collection(t, kind),
                &params,
                None,
                false,
                None,
                false,
            )
            .await?;
        reply.check()?;
        let data: Value = serde_json::from_slice(&reply.bytes)
            .map_err(|_| ProviderError::invalid("invalid recovery page"))?;
        let rows = array(&data)?;
        if reply.truncated || rows.len() > 25 {
            break;
        }
        for row in rows {
            let at = timestamp(row, "created_at")?;
            let source = if github {
                &row["head"]["ref"]
            } else {
                &row["source_branch"]
            };
            if previous.is_some_and(|p| p < at)
                || source != head
                || !seen.insert(item_number(t, row)?)
                || confidential(t, kind, row)?
            {
                return Err(ProviderError::invalid("inconsistent PR recovery page"));
            }
            previous = Some(at);
            items.push(summary(t, kind, row)?);
        }
        if !continuation(&reply, page, rows.len())? && rows.len() < 25 {
            return Ok(json!({"items":items,"recoveryComplete":true}));
        }
    }
    Ok(json!({"items":[],"recoveryComplete":false}))
}

fn is_github(t: &Transport) -> bool {
    t.provider == GitProviderKind::Github
}

fn collection(t: &Transport, kind: ForgeCommentKind) -> &'static str {
    match kind {
        ForgeCommentKind::Issue => "/issues",
        ForgeCommentKind::Pr if is_github(t) => "/pulls",
        ForgeCommentKind::Pr => "/merge_requests",
    }
}

fn item_number(t: &Transport, item: &Value) -> Result<u64> {
    let key = if is_github(t) { "number" } else { "iid" };
    let number = item[key]
        .as_u64()
        .ok_or_else(|| ProviderError::invalid("provider response missing forge item number"))?;
    validate_number(number)?;
    Ok(number)
}

fn matches_kind(t: &Transport, kind: ForgeCommentKind, item: &Value) -> bool {
    !is_github(t) || kind != ForgeCommentKind::Issue || item.get("pull_request").is_none()
}

fn confidential(t: &Transport, kind: ForgeCommentKind, item: &Value) -> Result<bool> {
    if !is_github(t) && kind == ForgeCommentKind::Issue {
        return item["confidential"]
            .as_bool()
            .ok_or_else(|| ProviderError::invalid("missing issue visibility"));
    }
    optional_bool(item, "confidential")
}

fn not_found() -> ProviderError {
    ProviderError::class("not_found", "forge item not found")
}

async fn parent(
    t: &Transport,
    kind: ForgeCommentKind,
    number: u64,
    allow_confidential: bool,
) -> Result<Value> {
    let reply = t
        .request(
            Method::GET,
            &format!("{}/{number}", collection(t, kind)),
            &[],
            None,
            false,
            None,
            false,
        )
        .await?;
    // GitHub's issue endpoint reports deleted issues as Gone when accessible.
    if reply.status == StatusCode::NOT_FOUND
        || (is_github(t) && kind == ForgeCommentKind::Issue && reply.status == StatusCode::GONE)
    {
        return Err(not_found());
    }
    let item = reply.json()?;
    if !matches_kind(t, kind, &item) || (confidential(t, kind, &item)? && !allow_confidential) {
        return Err(not_found());
    }
    if item_number(t, &item)? != number {
        return Err(ProviderError::invalid("forge item number mismatch"));
    }
    Ok(item)
}

fn item_state(kind: ForgeCommentKind, item: &Value) -> Result<&'static str> {
    match item["state"].as_str() {
        Some("open" | "opened" | "locked") => Ok("open"),
        Some("closed")
            if kind == ForgeCommentKind::Pr
                && (item["merged"] == true || !item["merged_at"].is_null()) =>
        {
            Ok("merged")
        }
        Some("closed") => Ok("closed"),
        Some("merged") if kind == ForgeCommentKind::Pr => Ok("merged"),
        _ => Err(ProviderError::invalid("invalid forge item state")),
    }
}

fn matches_state(state: ForgeItemListState, item_state: &str) -> bool {
    match state {
        ForgeItemListState::Open => item_state == "open",
        ForgeItemListState::Closed => matches!(item_state, "closed" | "merged"),
        ForgeItemListState::All => true,
    }
}

fn author(t: &Transport, item: &Value) -> Result<Value> {
    let github = is_github(t);
    let user = &item[if github { "user" } else { "author" }];
    let login = user[if github { "login" } else { "username" }]
        .as_str()
        .filter(|name| !name.is_empty());
    let mut author = json!({
        "login":login.unwrap_or("ghost"),
        "bot":if github { user["type"] == "Bot" } else { optional_bool(user, "bot")? },
    });
    if let Some(name) = user["name"].as_str() {
        author["name"] = json!(name);
    }
    // The forge's placeholder account does not represent the deleted author.
    if login.is_some_and(|name| !name.eq_ignore_ascii_case("ghost")) && !user["id"].is_null() {
        author["id"] = json!(provider_id(user, "id")?);
    }
    Ok(author)
}

fn timestamp(item: &Value, key: &str) -> Result<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(&string(item, key)?)
        .map(|date| date.with_timezone(&Utc))
        .map_err(|_| ProviderError::invalid("invalid forge item timestamp"))
}

fn format_timestamp(date: DateTime<Utc>) -> String {
    date.to_rfc3339_opts(SecondsFormat::AutoSi, true)
}

fn summary(t: &Transport, kind: ForgeCommentKind, item: &Value) -> Result<Value> {
    let labels = array(&item["labels"])?
        .iter()
        .map(|label| {
            if is_github(t) {
                string(label, "name")
            } else {
                label
                    .as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| ProviderError::invalid("invalid forge item label"))
            }
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(json!({
        "targetKind":kind,
        "number":item_number(t, item)?,
        "title":string(item, "title")?,
        "state":item_state(kind, item)?,
        "author":author(t, item)?,
        "labels":labels,
        "updatedAt":format_timestamp(timestamp(item, "updated_at")?),
        "url":string(item, if is_github(t) { "html_url" } else { "web_url" })?,
    }))
}

fn page_result(items: Vec<Value>, next_page: Option<usize>) -> Value {
    let mut value = json!({"items":items});
    if let Some(next) = next_page {
        value["nextPage"] = json!(next);
    }
    value
}

async fn list(
    t: &Transport,
    kind: ForgeCommentKind,
    state: ForgeItemListState,
    query: Option<&str>,
    first_page: usize,
) -> Result<Value> {
    let query = query.filter(|q| !q.is_empty());
    if let Some(digits) = query
        .map(|q| q.strip_prefix('#').unwrap_or(q))
        .filter(|q| !q.is_empty() && q.bytes().all(|b| b.is_ascii_digit()))
    {
        let Some(number) = digits
            .parse()
            .ok()
            .filter(|number| validate_number(*number).is_ok())
        else {
            return Ok(page_result(vec![], None));
        };
        let item = match parent(t, kind, number, false).await {
            Ok(item) => item,
            Err(error) if error.class == "not_found" => return Ok(page_result(vec![], None)),
            Err(error) => return Err(error),
        };
        let items = if matches_state(state, item_state(kind, &item)?) {
            vec![summary(t, kind, &item)?]
        } else {
            vec![]
        };
        return Ok(page_result(items, None));
    }

    let github = is_github(t);
    let scan_closed_mrs =
        !github && kind == ForgeCommentKind::Pr && state == ForgeItemListState::Closed;
    let provider_state = match state {
        ForgeItemListState::Open if !github => "opened",
        ForgeItemListState::Open => "open",
        ForgeItemListState::Closed if !scan_closed_mrs => "closed",
        _ => "all",
    };
    let title_query = query.filter(|_| github).map(str::to_lowercase);
    let scan_pages = if scan_closed_mrs || title_query.is_some() {
        SEARCH_PAGES
    } else {
        1
    };
    let last_page = MAX_PAGES.min(first_page + scan_pages - 1);
    for page in first_page..=last_page {
        let page_string = page.to_string();
        let page_size = LIST_PAGE_SIZE.to_string();
        let mut params = vec![
            ("state", provider_state),
            ("per_page", page_size.as_str()),
            ("page", page_string.as_str()),
        ];
        if !github {
            if kind == ForgeCommentKind::Issue {
                params.push(("confidential", "false"));
            }
            if let Some(query) = query {
                params.push(("search", query));
            }
        }
        let reply = t.get(collection(t, kind), &params).await?;
        let page_items = array(&reply)?;
        if page_items.len() > LIST_PAGE_SIZE {
            return Err(ProviderError::invalid(
                "forge item list page exceeds bounds",
            ));
        }
        let mut items = Vec::new();
        for item in page_items {
            if !matches_kind(t, kind, item)
                || confidential(t, kind, item)?
                || !matches_state(state, item_state(kind, item)?)
            {
                continue;
            }
            if let Some(query) = title_query.as_deref() {
                if !string(item, "title")?.to_lowercase().contains(query) {
                    continue;
                }
            }
            items.push(summary(t, kind, item)?);
        }
        let next = (page_items.len() == LIST_PAGE_SIZE && page < MAX_PAGES).then_some(page + 1);
        if next.is_none() || !items.is_empty() || page == last_page {
            return Ok(page_result(items, next));
        }
    }
    unreachable!("bounded nonempty page range");
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum EntryKind {
    Comment,
    Review,
    ReviewComment,
}

impl EntryKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Comment => "comment",
            Self::Review => "review",
            Self::ReviewComment => "review_comment",
        }
    }
}

fn cap_body(raw: &str, truncated: &mut bool) -> Value {
    // Redact before clipping so a credential spanning the clip point is removed.
    let sanitized = crate::redaction::redact_bytes(raw.as_bytes());
    let sanitized = String::from_utf8_lossy(&sanitized);
    let body = clip_utf8(&sanitized, BODY_BYTES);
    *truncated |= body.len() != sanitized.len() || raw.len() > BODY_BYTES;
    json!(body)
}

fn text_bytes(value: &Value) -> usize {
    match value {
        Value::String(s) => s.len(),
        Value::Array(entries) => entries.iter().map(text_bytes).sum(),
        Value::Object(fields) => fields.values().map(text_bytes).sum(),
        _ => 0,
    }
}

struct Conversation {
    seen: HashSet<(EntryKind, String)>,
    entries: Vec<(DateTime<Utc>, Value)>,
    bytes: usize,
    truncated: bool,
}

impl Conversation {
    /// Returns false when the shared conversation budget is exhausted.
    fn add(&mut self, t: &Transport, kind: EntryKind, data: &Value) -> Result<bool> {
        if !is_github(t)
            && (optional_bool(data, "system")?
                || optional_bool(data, "internal")?
                || optional_bool(data, "confidential")?)
        {
            return Ok(true);
        }
        let raw_body = data["body"].as_str().unwrap_or("");
        if kind == EntryKind::Review
            && (raw_body.trim().is_empty() || data["submitted_at"].is_null())
        {
            // Pending reviews and metadata-only approvals have no conversation body.
            return Ok(true);
        }

        let id = provider_id(data, "id")?;
        let dedup_kind = if is_github(t) {
            kind
        } else {
            EntryKind::Comment
        };
        if !self.seen.insert((dedup_kind, id.clone())) {
            return Ok(true);
        }
        if self.entries.len() == CONVERSATION_ENTRIES {
            self.truncated = true;
            return Ok(false);
        }
        let created = timestamp(
            data,
            if kind == EntryKind::Review {
                "submitted_at"
            } else {
                "created_at"
            },
        )?;
        let mut entry = json!({
            "id":id,
            "kind":kind.as_str(),
            "author":author(t, data)?,
            "createdAt":format_timestamp(created),
            "body":cap_body(raw_body, &mut self.truncated),
        });
        if kind == EntryKind::ReviewComment {
            let position = &data["position"];
            let (path, line) = if is_github(t) {
                (
                    data["path"].as_str(),
                    data["line"]
                        .as_u64()
                        .or_else(|| data["original_line"].as_u64()),
                )
            } else {
                let new_line = position["new_line"].as_u64();
                let old_line = position["old_line"].as_u64();
                let path = if new_line.is_none() && old_line.is_some() {
                    position["old_path"]
                        .as_str()
                        .or_else(|| position["new_path"].as_str())
                } else {
                    position["new_path"]
                        .as_str()
                        .or_else(|| position["old_path"].as_str())
                };
                (path, new_line.or(old_line))
            };
            if let Some(path) = path {
                entry["path"] = json!(path);
            }
            if let Some(line) = line.filter(|line| validate_number(*line).is_ok()) {
                entry["line"] = json!(line);
            }
        }

        let bytes = text_bytes(&entry);
        if self.bytes + bytes > TEXT_BYTES {
            self.truncated = true;
            return Ok(false);
        }
        self.bytes += bytes;
        self.entries.push((created, entry));
        Ok(true)
    }
}

async fn conversation(t: &Transport, kind: ForgeCommentKind, number: u64) -> Result<Conversation> {
    let sources = if is_github(t) {
        let mut sources = vec![(format!("/issues/{number}/comments"), EntryKind::Comment)];
        if kind == ForgeCommentKind::Pr {
            sources.extend([
                (format!("/pulls/{number}/reviews"), EntryKind::Review),
                (
                    format!("/pulls/{number}/comments"),
                    EntryKind::ReviewComment,
                ),
            ]);
        }
        sources
    } else {
        vec![(
            format!("{}/{number}/discussions", collection(t, kind)),
            EntryKind::Comment,
        )]
    };
    let mut conversation = Conversation {
        seen: HashSet::new(),
        entries: Vec::new(),
        bytes: 0,
        truncated: false,
    };
    'sources: for (path, entry_kind) in sources {
        for page in 1..=MAX_PAGES {
            let size = CONVERSATION_PAGE_SIZE.to_string();
            let page_string = page.to_string();
            let reply = t
                .request(
                    Method::GET,
                    &path,
                    &[("per_page", &size), ("page", &page_string)],
                    None,
                    false,
                    None,
                    false,
                )
                .await?;
            reply.check()?;
            let data: Value = serde_json::from_slice(&reply.bytes)
                .map_err(|_| ProviderError::invalid("invalid forge conversation page"))?;
            let items = array(&data)?;
            if items.len() > CONVERSATION_PAGE_SIZE {
                return Err(ProviderError::invalid(
                    "forge conversation page exceeds bounds",
                ));
            }
            for item in items {
                if is_github(t) {
                    if !conversation.add(t, entry_kind, item)? {
                        break 'sources;
                    }
                } else {
                    for note in array(&item["notes"])? {
                        let kind = if note["position"].is_null() {
                            EntryKind::Comment
                        } else {
                            EntryKind::ReviewComment
                        };
                        if !conversation.add(t, kind, note)? {
                            break 'sources;
                        }
                    }
                }
            }
            if !continuation(&reply, page, items.len())? {
                break;
            }
            if conversation.entries.len() == CONVERSATION_ENTRIES {
                conversation.truncated = true;
                break 'sources;
            }
            if page == MAX_PAGES {
                conversation.truncated = true;
            }
        }
    }
    conversation.entries.sort_by_key(|(created, _)| *created);
    Ok(conversation)
}

async fn read(
    t: &Transport,
    kind: ForgeCommentKind,
    number: u64,
    include_conversation: bool,
    allow_confidential: bool,
) -> Result<Value> {
    let mut data = parent(t, kind, number, allow_confidential).await?;
    let conversation = if include_conversation {
        let conversation = conversation(t, kind, number).await;
        // Check the parent again even when the conversation fetch fails: a
        // public-to-confidential transition takes priority over that outcome.
        data = parent(t, kind, number, allow_confidential).await?;
        Some(conversation?)
    } else {
        None
    };
    let mut truncated = false;
    let mut item = summary(t, kind, &data)?;
    item["body"] = cap_body(
        data[if is_github(t) { "body" } else { "description" }]
            .as_str()
            .unwrap_or(""),
        &mut truncated,
    );
    item["createdAt"] = json!(format_timestamp(timestamp(&data, "created_at")?));
    item["confidential"] = json!(confidential(t, kind, &data)?);
    let mut value = json!({"item":item,"truncated":truncated});
    if let Some(conversation) = conversation {
        value["conversation"] = json!(conversation
            .entries
            .into_iter()
            .map(|(_, entry)| entry)
            .collect::<Vec<_>>());
        value["truncated"] = json!(truncated || conversation.truncated);
    }
    enforce_read_caps(&mut value)?;
    Ok(value)
}

/// Reapply output bounds after registry redaction, which can expand strings.
pub(super) fn enforce_read_caps(value: &mut Value) -> Result<()> {
    let mut truncated = value["truncated"] == true;
    fn clip(value: &mut Value, truncated: &mut bool) {
        if let Some(body) = value["body"].as_str().filter(|s| s.len() > BODY_BYTES) {
            let body = clip_utf8(body, BODY_BYTES);
            value["body"] = json!(body);
            *truncated = true;
        }
    }
    clip(&mut value["item"], &mut truncated);
    let mut bytes = text_bytes(&value["item"]);
    if bytes > TEXT_BYTES {
        return Err(ProviderError::invalid("forge item metadata exceeds bounds"));
    }
    if let Some(entries) = value.get_mut("conversation").and_then(Value::as_array_mut) {
        let original_count = entries.len();
        // Count the retained prefix only after accounting for each clipped entry.
        let mut count = 0;
        for entry in entries.iter_mut().take(CONVERSATION_ENTRIES) {
            clip(entry, &mut truncated);
            bytes += text_bytes(entry);
            if bytes > TEXT_BYTES {
                break;
            }
            count += 1;
        }
        entries.truncate(count);
        truncated |= original_count != count;
    }
    value["truncated"] = json!(truncated);
    Ok(())
}
