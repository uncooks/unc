//! Receipt-bearing forge operations.
use super::{github, gitlab, transport::*};
use crate::types::{
    ForgeCommentKind, ForgeCommentTarget, ForgeReaction, GitProviderKind, ProviderOperation,
};
use reqwest::Method;
use serde_json::{json, Value};
use std::collections::HashSet;

const BODY_LIMIT: usize = 65_536;
const MARKER_LIMIT: usize = 256;
const OPEN_PR_LIMIT: usize = 10;

fn is_github(t: &Transport) -> bool {
    t.provider == GitProviderKind::Github
}
fn decimal(value: &str) -> Result<&str> {
    if value.is_empty()
        || value.len() > 20
        || value.starts_with('0')
        || !value.bytes().all(|c| c.is_ascii_digit())
    {
        return Err(ProviderError::invalid("invalid forge id"));
    }
    Ok(value)
}
pub(super) fn provider_id(value: &Value, key: &str) -> Result<String> {
    let value = id(value, key)?;
    decimal(&value)?;
    Ok(value)
}
pub(super) fn number(number: u64) -> Result<()> {
    if number == 0 || number > 9_007_199_254_740_991 {
        return Err(ProviderError::invalid("invalid conversation number"));
    }
    Ok(())
}
fn body(body: &str) -> Result<()> {
    if body.is_empty() || body.len() > BODY_LIMIT {
        return Err(ProviderError::invalid("comment body exceeds bounds"));
    }
    Ok(())
}
fn marker(marker: &str) -> Result<()> {
    if marker.len() > MARKER_LIMIT || !marker.starts_with("<!-- unc:") || !marker.ends_with(" -->")
    {
        return Err(ProviderError::invalid("invalid comment marker"));
    }
    let inner = &marker[9..marker.len() - 4];
    if inner.is_empty()
        || !inner
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b":_-".contains(&c))
    {
        return Err(ProviderError::invalid("invalid comment marker"));
    }
    Ok(())
}
fn parent(t: &Transport, target: ForgeCommentTarget) -> Result<String> {
    number(target.number)?;
    Ok(format!(
        "/{}/{}",
        if is_github(t) || target.kind == ForgeCommentKind::Issue {
            "issues"
        } else {
            "merge_requests"
        },
        target.number
    ))
}
fn comments(t: &Transport, target: ForgeCommentTarget) -> Result<String> {
    Ok(format!(
        "{}/{}",
        parent(t, target)?,
        if is_github(t) { "comments" } else { "notes" }
    ))
}
fn comment(t: &Transport, target: ForgeCommentTarget, comment_id: &str) -> Result<String> {
    decimal(comment_id)?;
    Ok(if is_github(t) {
        format!("/issues/comments/{comment_id}")
    } else {
        format!("{}/{comment_id}", comments(t, target)?)
    })
}
fn uncertain_receipt(mut error: ProviderError) -> ProviderError {
    error.class = "ambiguous";
    error
}
/// HTTP submission errors and unreadable successful receipts are not no-send evidence.
async fn mutate(
    t: &Transport,
    method: Method,
    path: &str,
    payload: Option<Value>,
) -> Result<Reply> {
    t.request(method, path, &[], payload, false, None, false)
        .await
        .map_err(|e| {
            let e = t.uncertain(e);
            if e.class == "invalid" {
                uncertain_receipt(e)
            } else {
                e
            }
        })
}
fn mutation_json(t: &Transport, reply: Reply) -> Result<Value> {
    reply.check().map_err(|e| t.uncertain(e))?;
    serde_json::from_slice(&reply.bytes).map_err(|_| {
        ProviderError::class(
            "ambiguous",
            "provider returned an unreadable mutation receipt",
        )
    })
}
fn receipt(t: &Transport, target: ForgeCommentTarget, value: &Value) -> Result<Value> {
    let comment_id = provider_id(value, "id")?;
    let author_id = provider_id(&value[if is_github(t) { "user" } else { "author" }], "id")?;
    let mut url = t.repository_url.clone();
    let path = url.path().trim_end_matches('/');
    let repo_path = if path.to_ascii_lowercase().ends_with(".git") {
        &path[..path.len() - 4]
    } else {
        path
    }
    .to_owned();
    let suffix = if is_github(t) {
        if target.kind == ForgeCommentKind::Issue {
            "issues"
        } else {
            "pull"
        }
    } else if target.kind == ForgeCommentKind::Issue {
        "-/issues"
    } else {
        "-/merge_requests"
    };
    url.set_path(&format!("{repo_path}/{suffix}/{}", target.number));
    url.set_fragment(Some(&format!(
        "{}{comment_id}",
        if is_github(t) {
            "issuecomment-"
        } else {
            "note_"
        }
    )));
    if is_github(t) {
        url.set_host(Some("github.com"))
            .map_err(|_| ProviderError::invalid("invalid comment origin"))?;
        let actual = url::Url::parse(&string(value, "html_url")?)
            .map_err(|_| ProviderError::invalid("invalid comment URL"))?;
        if actual.origin() != url.origin()
            || !actual.path().eq_ignore_ascii_case(url.path())
            || actual.fragment() != url.fragment()
            || actual.query().is_some()
            || !actual.username().is_empty()
            || actual.password().is_some()
        {
            return Err(ProviderError::invalid(
                "comment URL does not match admitted target",
            ));
        }
    }
    Ok(json!({"commentId":comment_id,"url":url.as_str(),"authorId":author_id}))
}
fn reaction_name(t: &Transport, reaction: ForgeReaction) -> &'static str {
    use ForgeReaction::*;
    match (is_github(t), reaction) {
        (true, PlusOne) => "+1",
        (true, MinusOne) => "-1",
        (true, Laugh) => "laugh",
        (true, Hooray) => "hooray",
        (false, PlusOne) => "thumbsup",
        (false, MinusOne) => "thumbsdown",
        (false, Laugh) => "laughing",
        (false, Hooray) => "tada",
        (_, Confused) => "confused",
        (_, Heart) => "heart",
        (_, Rocket) => "rocket",
        (_, Eyes) => "eyes",
    }
}
fn reactions(t: &Transport, target: ForgeCommentTarget, comment_id: &str) -> Result<String> {
    Ok(format!(
        "{}/{}",
        comment(t, target, comment_id)?,
        if is_github(t) {
            "reactions"
        } else {
            "award_emoji"
        }
    ))
}
pub(super) fn continuation(reply: &Reply, page: usize, count: usize) -> Result<bool> {
    let invalid = || ProviderError::invalid("invalid pagination continuation");
    let next_header = reply
        .headers
        .get("x-next-page")
        .map(|value| {
            let next = value.to_str().map_err(|_| invalid())?;
            if next.is_empty() {
                return Ok(false);
            }
            if next.parse::<usize>().ok() != Some(page + 1) {
                return Err(invalid());
            }
            Ok(true)
        })
        .transpose()?;
    let next_link = reply
        .headers
        .get("link")
        .map(|value| {
            let link = value.to_str().map_err(|_| invalid())?;
            let mut next = false;
            for part in link.split(',') {
                let (raw, attributes) = part
                    .trim()
                    .strip_prefix('<')
                    .and_then(|p| p.split_once('>'))
                    .ok_or_else(invalid)?;
                let url = url::Url::parse(raw).map_err(|_| invalid())?;
                let relations = attributes
                    .split(';')
                    .filter_map(|attribute| attribute.trim().strip_prefix("rel="))
                    .collect::<Vec<_>>();
                if relations.len() != 1 {
                    return Err(invalid());
                }
                let raw_relation = relations[0];
                let relation = if raw_relation.starts_with('"') {
                    raw_relation
                        .strip_prefix('"')
                        .and_then(|value| value.strip_suffix('"'))
                        .ok_or_else(invalid)?
                } else {
                    raw_relation
                };
                if relation.contains('"') || relation.is_empty() {
                    return Err(invalid());
                }
                if relation.split_whitespace().any(|rel| rel == "next") {
                    let pages = url
                        .query_pairs()
                        .filter(|(key, _)| key == "page")
                        .collect::<Vec<_>>();
                    if next
                        || pages.len() != 1
                        || pages[0].1.parse::<usize>().ok() != Some(page + 1)
                    {
                        return Err(invalid());
                    }
                    // Only the locally constructed page number is used for authenticated requests.
                    next = true;
                }
            }
            Ok(next)
        })
        .transpose()?;
    if let (Some(a), Some(b)) = (next_header, next_link) {
        if a != b {
            return Err(invalid());
        }
    }
    // Without continuation metadata only a short page proves exhaustion.
    Ok(next_header.or(next_link).unwrap_or(count == 100))
}
async fn find_marker(
    t: &Transport,
    target: ForgeCommentTarget,
    mark: &str,
    author: &str,
) -> Result<Value> {
    marker(mark)?;
    decimal(author)?;
    let path = comments(t, target)?;
    let mut found = None;
    let mut seen = HashSet::new();
    for page in 1..=MAX_PAGES {
        let page_string = page.to_string();
        let mut query = vec![("per_page", "100"), ("page", page_string.as_str())];
        // GitHub documents ascending issue-comment ids; GitLab defaults to descending.
        if !is_github(t) {
            query.extend([("sort", "asc"), ("order_by", "created_at")]);
        }
        let reply = match t
            .request(Method::GET, &path, &query, None, false, None, false)
            .await
        {
            Ok(reply) => reply,
            Err(e) if matches!(e.class, "deadline" | "invalid" | "transient") => {
                return Ok(json!({"status":"incomplete"}))
            }
            Err(e) => return Err(e),
        };
        reply.check()?;
        let value: Value = match serde_json::from_slice(&reply.bytes) {
            Ok(v) => v,
            Err(_) => return Ok(json!({"status":"incomplete"})),
        };
        let Some(items) = value.as_array() else {
            return Ok(json!({"status":"incomplete"}));
        };
        if items.len() > 100 {
            return Ok(json!({"status":"incomplete"}));
        }
        let next = match continuation(&reply, page, items.len()) {
            Ok(next) => next,
            Err(_) => return Ok(json!({"status":"incomplete"})),
        };
        for item in items {
            let item_id = match provider_id(item, "id") {
                Ok(id) => id,
                Err(_) => return Ok(json!({"status":"incomplete"})),
            };
            if !seen.insert(item_id) {
                return Ok(json!({"status":"incomplete"}));
            }
            let owner = if is_github(t) {
                &item["user"]
            } else {
                &item["author"]
            };
            if item["system"] == true {
                continue;
            }
            let owner_id = match provider_id(owner, "id") {
                Ok(id) => id,
                Err(_) => return Ok(json!({"status":"incomplete"})),
            };
            if owner_id != author {
                continue;
            }
            let Some(text) = item["body"].as_str() else {
                return Ok(json!({"status":"incomplete"}));
            };
            if text.lines().any(|line| line.trim() == mark) {
                if found.is_some() {
                    return Ok(json!({"status":"ambiguous"}));
                }
                found = Some(match receipt(t, target, item) {
                    Ok(r) => r,
                    Err(_) => return Ok(json!({"status":"incomplete"})),
                });
            }
        }
        if !next {
            return Ok(match found {
                Some(comment) => json!({"status":"found","comment":comment}),
                None => json!({"status":"notFound"}),
            });
        }
    }
    Ok(json!({"status":"incomplete"}))
}
async fn own_reaction(
    t: &Transport,
    path: &str,
    name: &str,
    author: &str,
) -> Result<Option<String>> {
    let mut found = None;
    let mut seen = HashSet::new();
    for page in 1..=MAX_PAGES {
        let reply = t
            .request(
                Method::GET,
                path,
                &[("per_page", "100"), ("page", &page.to_string())],
                None,
                false,
                None,
                false,
            )
            .await?;
        reply.check()?;
        let value: Value = serde_json::from_slice(&reply.bytes)
            .map_err(|_| ProviderError::invalid("invalid reaction list"))?;
        let items = array(&value)?;
        if items.len() > 100 {
            return Err(ProviderError::invalid("reaction page exceeds bounds"));
        }
        let next = continuation(&reply, page, items.len())?;
        for item in items {
            let item_id = provider_id(item, "id")?;
            if !seen.insert(item_id.clone()) {
                return Err(ProviderError::invalid("reaction pagination cycle"));
            }
            if item[if is_github(t) { "content" } else { "name" }] == name
                && provider_id(&item["user"], "id")? == author
            {
                let previous = found.replace(item_id);
                if previous.is_some() {
                    return Err(ProviderError::class("ambiguous", "multiple own reactions"));
                }
            }
        }
        if !next {
            return Ok(found);
        }
    }
    Err(ProviderError::class(
        "ambiguous",
        "reaction lookup incomplete",
    ))
}

// Read budgets are independent of provider-controlled pagination and content sizes.
const CONVERSATION_PAGES: usize = 10;
const CONVERSATION_MESSAGES: usize = 100;
const CONVERSATION_BODY_BYTES: usize = 4096;
const CONVERSATION_BYTES: usize = 65_536;

pub(super) fn clip_utf8(text: &str, limit: usize) -> &str {
    let mut end = text.len().min(limit);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn conversation_url(t: &Transport, target: ForgeCommentTarget, item: &Value, id: &str) -> Value {
    let key = if is_github(t) { "html_url" } else { "web_url" };
    let Some(raw) = item[key].as_str() else {
        return Value::Null;
    };
    let Ok(actual) = url::Url::parse(raw) else {
        return Value::Null;
    };
    let mut expected = t.repository_url.clone();
    let path = expected.path().trim_end_matches('/');
    let path = if path.to_ascii_lowercase().ends_with(".git") {
        &path[..path.len() - 4]
    } else {
        path
    }
    .to_owned();
    let kind = match (is_github(t), target.kind) {
        (true, ForgeCommentKind::Issue) => "issues",
        (true, ForgeCommentKind::Pr) => "pull",
        (false, ForgeCommentKind::Issue) => "-/issues",
        (false, ForgeCommentKind::Pr) => "-/merge_requests",
    };
    expected.set_path(&format!("{path}/{kind}/{}", target.number));
    expected.set_fragment(Some(&format!(
        "{}{id}",
        if is_github(t) {
            "issuecomment-"
        } else {
            "note_"
        }
    )));
    if actual.origin() != expected.origin()
        || !actual.path().eq_ignore_ascii_case(expected.path())
        || actual.fragment() != expected.fragment()
        || actual.query().is_some()
        || !actual.username().is_empty()
        || actual.password().is_some()
    {
        Value::Null
    } else {
        json!(actual.as_str())
    }
}

pub(super) fn optional_bool(value: &Value, key: &str) -> Result<bool> {
    match value.get(key) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(value)) => Ok(*value),
        _ => Err(ProviderError::invalid("invalid conversation boolean")),
    }
}

fn conversation_message(
    t: &Transport,
    target: ForgeCommentTarget,
    item: &Value,
    truncated: &mut bool,
) -> Result<Value> {
    let id = provider_id(item, "id")?;
    let raw_body = item["body"]
        .as_str()
        .ok_or_else(|| ProviderError::invalid("invalid conversation body"))?;
    let body = clip_utf8(raw_body, CONVERSATION_BODY_BYTES);
    *truncated |= body.len() != raw_body.len();
    let created = chrono::DateTime::parse_from_rfc3339(&string(item, "created_at")?)
        .map_err(|_| ProviderError::invalid("invalid conversation timestamp"))?
        .with_timezone(&chrono::Utc)
        .to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true);
    let author = &item[if is_github(t) { "user" } else { "author" }];
    let (author_id, author_name, bot) = if author.is_null() {
        (Value::Null, Value::Null, false)
    } else {
        let id = provider_id(author, "id")?;
        let name = string(author, if is_github(t) { "login" } else { "username" })?;
        if name.len() > 256 || name.chars().any(char::is_control) {
            return Err(ProviderError::invalid("invalid conversation author"));
        }
        let bot = if is_github(t) {
            author["type"] == "Bot"
        } else {
            optional_bool(author, "bot")?
        };
        (json!(id), json!(name), bot)
    };
    Ok(
        json!({"id":id,"authorId":author_id,"authorName":author_name,"body":body,
        "createdAt":created,"url":conversation_url(t,target,item,&id),"isBot":bot}),
    )
}

/// Extract page numbers only; authenticated requests always use our own URL.
fn conversation_tail(t: &Transport, path: &str, reply: &Reply) -> Result<Option<usize>> {
    let Some(header) = reply.headers.get("link") else {
        return Ok(None);
    };
    let invalid = || ProviderError::invalid("invalid conversation tail pagination");
    let expected = t.url(path, &[], false)?;
    let mut last = None;
    for part in header.to_str().map_err(|_| invalid())?.split(',') {
        let (raw, attrs) = part
            .trim()
            .strip_prefix('<')
            .and_then(|p| p.split_once('>'))
            .ok_or_else(invalid)?;
        let url = url::Url::parse(raw).map_err(|_| invalid())?;
        if url.origin() != expected.origin()
            || url.path() != expected.path()
            || url.fragment().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err(invalid());
        }
        let pairs = url.query_pairs().collect::<Vec<_>>();
        let pages = pairs
            .iter()
            .filter(|(k, _)| k == "page")
            .collect::<Vec<_>>();
        if pages.len() != 1
            || pairs
                .iter()
                .any(|(k, v)| k != "page" && !(k == "per_page" && v == "100"))
        {
            return Err(invalid());
        }
        let page = pages[0]
            .1
            .parse::<usize>()
            .ok()
            .filter(|n| *n > 0 && *n <= 9_007_199_254_740_991)
            .ok_or_else(invalid)?;
        let relations = attrs
            .split(';')
            .filter_map(|a| a.trim().strip_prefix("rel="))
            .collect::<Vec<_>>();
        if relations.len() != 1 {
            return Err(invalid());
        }
        let raw_relation = relations[0];
        let relation = if raw_relation.starts_with('"') {
            raw_relation
                .strip_prefix('"')
                .and_then(|v| v.strip_suffix('"'))
                .ok_or_else(invalid)?
        } else {
            raw_relation
        };
        if relation.is_empty() || relation.contains('"') {
            return Err(invalid());
        }
        if relation.split_whitespace().any(|r| r == "last") && last.replace(page).is_some() {
            return Err(invalid());
        }
    }
    Ok(last)
}

/// GitHub omits pagination headers when every result fits on one page, so
/// their absence ends a conversation read even when that page is full.
fn conversation_continuation(
    t: &Transport,
    reply: &Reply,
    page: usize,
    count: usize,
) -> Result<bool> {
    if is_github(t)
        && reply.headers.get("link").is_none()
        && reply.headers.get("x-next-page").is_none()
    {
        return Ok(false);
    }
    continuation(reply, page, count)
}

async fn conversation_page(t: &Transport, path: &str, page: usize) -> Result<(Reply, Vec<Value>)> {
    let page = page.to_string();
    let mut query = vec![("per_page", "100"), ("page", page.as_str())];
    if !is_github(t) {
        query.extend([("order_by", "created_at"), ("sort", "desc")]);
    }
    let reply = t
        .request(Method::GET, path, &query, None, false, None, false)
        .await?;
    reply.check()?;
    let value: Value = serde_json::from_slice(&reply.bytes)
        .map_err(|_| ProviderError::invalid("invalid conversation page"))?;
    let items = array(&value)?;
    if items.len() > 100 {
        return Err(ProviderError::invalid("conversation page exceeds bounds"));
    }
    Ok((reply, items.to_vec()))
}

async fn read_conversation(t: &Transport, target: ForgeCommentTarget) -> Result<Value> {
    let path = comments(t, target)?;
    let (first, items) = conversation_page(t, &path, 1).await?;
    let mut truncated = false;
    let mut seen = HashSet::new();
    let mut messages = Vec::new();
    let mut page = 1;
    let mut scanned = 1;
    let mut current = (first, items);
    if is_github(t) {
        let last = conversation_tail(t, &path, &current.0)?;
        let has_next = conversation_continuation(t, &current.0, 1, current.1.len())?;
        if let Some(last) = last.filter(|n| *n > 1) {
            if !has_next {
                return Err(ProviderError::invalid("inconsistent conversation tail"));
            }
            page = last;
            current = conversation_page(t, &path, page).await?;
            scanned += 1;
        } else if has_next {
            // Without a tail witness an ascending first page cannot establish newest messages.
            return Ok(json!({"messages":[],"truncated":true}));
        }
    }
    loop {
        let (reply, mut items) = current;
        let has_next = conversation_continuation(t, &reply, page, items.len())?;
        if is_github(t) {
            // A next page at the discovered tail means the provider changed during this read.
            if scanned <= 2 {
                truncated |= has_next;
            }
            items.reverse();
        }
        for item in items {
            let id = provider_id(&item, "id")?;
            if !seen.insert(id) {
                truncated = true;
                continue;
            }
            if !is_github(t)
                && (optional_bool(&item, "system")?
                    || optional_bool(&item, "internal")?
                    || optional_bool(&item, "confidential")?)
            {
                continue;
            }
            if messages.len() == CONVERSATION_MESSAGES {
                truncated = true;
                break;
            }
            messages.push(conversation_message(t, target, &item, &mut truncated)?);
        }
        let more = if is_github(t) { page > 1 } else { has_next };
        if !more {
            break;
        }
        if messages.len() == CONVERSATION_MESSAGES || scanned == CONVERSATION_PAGES {
            truncated = true;
            break;
        }
        page = if is_github(t) { page - 1 } else { page + 1 };
        current = conversation_page(t, &path, page).await?;
        scanned += 1;
    }
    // RFC3339 timestamps are normalized before sorting; parse to compare fractional seconds correctly.
    messages.sort_by(|a, b| {
        let timestamp = |v: &Value| {
            chrono::DateTime::parse_from_rfc3339(v["createdAt"].as_str().unwrap()).unwrap()
        };
        timestamp(a).cmp(&timestamp(b)).then_with(|| {
            let a = a["id"].as_str().unwrap();
            let b = b["id"].as_str().unwrap();
            a.len().cmp(&b.len()).then(a.cmp(b))
        })
    });
    while serde_json::to_vec(&json!({"messages":messages,"truncated":truncated}))
        .map_err(|_| ProviderError::invalid("invalid conversation result"))?
        .len()
        > CONVERSATION_BYTES
    {
        messages.remove(0);
        truncated = true;
    }
    Ok(json!({"messages":messages,"truncated":truncated}))
}

/// Validate caller-controlled fields before any credentialed HTTP request.
fn validate<'a>(t: &Transport, op: &'a ProviderOperation) -> Result<&'a str> {
    use ProviderOperation::*;
    let expected = match op {
        GetPostingIdentity {
            expected_repository_id,
            app_slug,
        } => {
            if is_github(t)
                && app_slug.as_ref().is_some_and(|slug| {
                    slug.is_empty()
                        || slug.len() > 100
                        || !slug.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
                        || slug.starts_with('-')
                        || slug.ends_with('-')
                })
            {
                return Err(ProviderError::invalid("invalid GitHub App slug"));
            }
            expected_repository_id
        }
        ReadConversation {
            expected_repository_id,
            target,
        }
        | GetCommentTarget {
            expected_repository_id,
            target,
        }
        | PostComment {
            expected_repository_id,
            target,
            ..
        }
        | UpdateComment {
            expected_repository_id,
            target,
            ..
        }
        | DeleteComment {
            expected_repository_id,
            target,
            ..
        }
        | AddReaction {
            expected_repository_id,
            target,
            ..
        }
        | RemoveReaction {
            expected_repository_id,
            target,
            ..
        }
        | FindCommentByMarker {
            expected_repository_id,
            target,
            ..
        } => {
            number(target.number)?;
            expected_repository_id
        }
        GetPullRequestTarget {
            expected_repository_id,
            number: n,
        } => {
            number(*n)?;
            expected_repository_id
        }
        ListOpenPullRequestsByHead {
            expected_repository_id,
            head_branch,
        } => {
            if head_branch.is_empty()
                || head_branch.len() > 512
                || head_branch.chars().any(char::is_control)
            {
                return Err(ProviderError::invalid("invalid head branch"));
            }
            expected_repository_id
        }
        ResolveTagCommit {
            expected_repository_id,
            tag,
            object_sha,
        } => {
            if tag.is_some() == object_sha.is_some() || (!is_github(t) && object_sha.is_some()) {
                return Err(ProviderError::invalid("invalid tag resolution input"));
            }
            if let Some(tag) = tag {
                if tag.is_empty() || tag.len() > 512 || tag.chars().any(char::is_control) {
                    return Err(ProviderError::invalid("invalid tag"));
                }
                segment(tag)?;
            }
            if let Some(object_sha) = object_sha {
                sha(&json!(object_sha))?;
            }
            expected_repository_id
        }
        _ => {
            return Err(ProviderError::invalid(
                "unsupported forge routing operation",
            ))
        }
    };
    match op {
        PostComment { body: text, .. } | UpdateComment { body: text, .. } => body(text)?,
        _ => {}
    }
    match op {
        UpdateComment { comment_id, .. }
        | DeleteComment { comment_id, .. }
        | AddReaction { comment_id, .. }
        | RemoveReaction { comment_id, .. } => {
            decimal(comment_id)?;
        }
        _ => {}
    }
    match op {
        AddReaction { author_id, .. } | FindCommentByMarker { author_id, .. } => {
            decimal(author_id)?;
        }
        RemoveReaction { reaction_id, .. } => {
            decimal(reaction_id)?;
        }
        _ => {}
    }
    if let FindCommentByMarker { marker: value, .. } = op {
        marker(value)?;
    }
    decimal(expected)
}

pub(super) async fn execute(t: &Transport, op: ProviderOperation) -> Result<Value> {
    use ProviderOperation::*;
    let expected = validate(t, &op)?;
    let bound = t.bind_repository(expected).await?;
    let t = &bound;
    match op {
        GetPostingIdentity { app_slug, .. } => {
            let path = if is_github(t) {
                match app_slug {
                    Some(slug) => {
                        if slug.is_empty()
                            || slug.len() > 100
                            || !slug.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
                            || slug.starts_with('-')
                            || slug.ends_with('-')
                        {
                            return Err(ProviderError::invalid("invalid GitHub App slug"));
                        }
                        format!("/users/{}", segment(&format!("{slug}[bot]"))?)
                    }
                    None => "/user".to_owned(),
                }
            } else {
                "/user".to_owned()
            };
            let data = t
                .request(Method::GET, &path, &[], None, true, None, false)
                .await?
                .json()?;
            let author_id = provider_id(&data, "id")?;
            let login = string(&data, if is_github(t) { "login" } else { "username" })?;
            if login.len() > 256 || login.chars().any(char::is_control) {
                return Err(ProviderError::invalid("invalid posting identity login"));
            }
            Ok(json!({"authorId":author_id,"login":login}))
        }
        ReadConversation { target, .. } => read_conversation(t, target).await,
        GetCommentTarget { target, .. } => {
            number(target.number)?;
            let path = if is_github(t) && target.kind == ForgeCommentKind::Pr {
                format!("/pulls/{}", target.number)
            } else {
                parent(t, target)?
            };
            let data = t.get(&path, &[]).await?;
            let state = if data["merged"] == true {
                "merged"
            } else {
                match data["state"].as_str() {
                    Some("open" | "opened") => "open",
                    Some("closed") => "closed",
                    Some("merged") => "merged",
                    Some("locked") => "locked",
                    _ => return Err(ProviderError::invalid("invalid target state")),
                }
            };
            let confidential = if is_github(t) {
                false
            } else if target.kind == ForgeCommentKind::Issue {
                data["confidential"]
                    .as_bool()
                    .ok_or_else(|| ProviderError::invalid("missing issue visibility"))?
            } else {
                data["confidential"].as_bool().unwrap_or(false)
            };
            let mut result = json!({"exists":true,"confidential":confidential,"state":state});
            if let Some(locked) = data[if is_github(t) {
                "locked"
            } else {
                "discussion_locked"
            }]
            .as_bool()
            {
                result["locked"] = json!(locked);
            }
            Ok(result)
        }
        PostComment {
            target, body: text, ..
        } => {
            body(&text)?;
            let path = comments(t, target)?;
            let reply = mutate(t, Method::POST, &path, Some(json!({"body":text}))).await?;
            let value = mutation_json(t, reply)?;
            receipt(t, target, &value).map_err(uncertain_receipt)
        }
        UpdateComment {
            target,
            comment_id,
            body: text,
            ..
        } => {
            body(&text)?;
            number(target.number)?;
            let path = comment(t, target, &comment_id)?;
            if !verify_comment_target(t, target, &comment_id).await? {
                return Err(ProviderError::class("not_found", "comment not found"));
            }
            let reply = mutate(
                t,
                if is_github(t) {
                    Method::PATCH
                } else {
                    Method::PUT
                },
                &path,
                Some(json!({"body":text})),
            )
            .await?;
            let value = mutation_json(t, reply)?;
            let result = receipt(t, target, &value).map_err(uncertain_receipt)?;
            if result["commentId"] != comment_id {
                return Err(ProviderError::class(
                    "ambiguous",
                    "mutation receipt id mismatch",
                ));
            }
            Ok(result)
        }
        DeleteComment {
            target, comment_id, ..
        } => {
            number(target.number)?;
            let path = comment(t, target, &comment_id)?;
            if !verify_comment_target(t, target, &comment_id).await? {
                return Ok(json!({"status":"alreadyAbsent"}));
            }
            remove(t, target, &path).await
        }
        AddReaction {
            target,
            comment_id,
            reaction,
            author_id,
            ..
        } => {
            number(target.number)?;
            decimal(&author_id)?;
            let path = reactions(t, target, &comment_id)?;
            if !verify_comment_target(t, target, &comment_id).await? {
                return Err(ProviderError::class("not_found", "comment not found"));
            }
            let name = reaction_name(t, reaction);
            if let Some(reaction_id) = own_reaction(t, &path, name, &author_id).await? {
                return Ok(json!({"reactionId":reaction_id}));
            }
            let payload = if is_github(t) {
                json!({"content":name})
            } else {
                json!({"name":name})
            };
            let reply = mutate(t, Method::POST, &path, Some(payload)).await?;
            if !is_github(t) && matches!(reply.status.as_u16(), 400 | 404 | 409 | 422) {
                if let Some(reaction_id) = own_reaction(t, &path, name, &author_id).await? {
                    return Ok(json!({"reactionId":reaction_id}));
                }
            }
            let value = mutation_json(t, reply)?;
            if value[if is_github(t) { "content" } else { "name" }] != name {
                return Err(ProviderError::class(
                    "ambiguous",
                    "reaction content mismatch",
                ));
            }
            if provider_id(&value["user"], "id").map_err(uncertain_receipt)? != author_id {
                return Err(ProviderError::class(
                    "ambiguous",
                    "reaction author mismatch",
                ));
            }
            Ok(json!({"reactionId":provider_id(&value,"id").map_err(uncertain_receipt)?}))
        }
        RemoveReaction {
            target,
            comment_id,
            reaction_id,
            ..
        } => {
            number(target.number)?;
            decimal(&reaction_id)?;
            let path = format!("{}/{}", reactions(t, target, &comment_id)?, reaction_id);
            if !verify_comment_target(t, target, &comment_id).await? {
                return Ok(json!({"status":"alreadyAbsent"}));
            }
            remove(t, target, &path).await
        }
        FindCommentByMarker {
            target,
            marker,
            author_id,
            ..
        } => find_marker(t, target, &marker, &author_id).await,
        GetPullRequestTarget { number: n, .. } => get_target(t, n).await,
        ListOpenPullRequestsByHead { head_branch, .. } => list_by_head(t, &head_branch).await,
        ResolveTagCommit {
            tag, object_sha, ..
        } => resolve_tag(t, tag, object_sha).await,
        _ => Err(ProviderError::invalid(
            "unsupported forge routing operation",
        )),
    }
}
async fn verify_comment_target(
    t: &Transport,
    target: ForgeCommentTarget,
    comment_id: &str,
) -> Result<bool> {
    if !is_github(t) {
        return Ok(true);
    }
    let path = comment(t, target, comment_id)?;
    let reply = t
        .request(Method::GET, &path, &[], None, false, None, false)
        .await?;
    if reply.status.as_u16() == 404 {
        visible_parent(t, target).await?;
        return Ok(false);
    }
    let value = reply.json()?;
    if provider_id(&value, "id")? != comment_id {
        return Err(ProviderError::invalid("comment identity mismatch"));
    }
    receipt(t, target, &value)?;
    Ok(true)
}
async fn visible_parent(t: &Transport, target: ForgeCommentTarget) -> Result<()> {
    let path = if is_github(t) && target.kind == ForgeCommentKind::Pr {
        format!("/pulls/{}", target.number)
    } else {
        parent(t, target)?
    };
    t.get(&path, &[]).await?;
    Ok(())
}
async fn remove(t: &Transport, target: ForgeCommentTarget, path: &str) -> Result<Value> {
    let reply = mutate(t, Method::DELETE, path, None).await?;
    if reply.status.as_u16() == 404 {
        visible_parent(t, target).await?;
        return Ok(json!({"status":"alreadyAbsent"}));
    }
    reply.check().map_err(|e| t.uncertain(e))?;
    Ok(json!({"status":"deleted"}))
}
pub(super) fn sha(value: &Value) -> Result<String> {
    let value = value
        .as_str()
        .filter(|s| matches!(s.len(), 40 | 64) && s.bytes().all(|c| c.is_ascii_hexdigit()))
        .ok_or_else(|| ProviderError::invalid("invalid commit SHA"))?;
    Ok(value.to_ascii_lowercase())
}
fn repository_identity(value: &Value, path_key: &str) -> Result<Value> {
    let id = provider_id(value, "id")?;
    let full_path = string(value, path_key)?;
    if full_path.len() > 1024
        || full_path
            .split('/')
            .any(|p| p.is_empty() || matches!(p, "." | ".."))
        || !full_path.contains('/')
    {
        return Err(ProviderError::invalid("invalid head repository path"));
    }
    Ok(json!({"id":id,"fullPath":full_path}))
}
async fn gitlab_head_repository(t: &Transport, data: &Value) -> Result<Value> {
    if data["source_project_id"].is_null() {
        return Ok(Value::Null);
    }
    let source_id = provider_id(data, "source_project_id")?;
    let reply = t
        .request(
            Method::GET,
            &format!("/projects/{source_id}"),
            &[],
            None,
            true,
            None,
            false,
        )
        .await?;
    if reply.status.as_u16() == 404 {
        return Ok(Value::Null);
    }
    let repo = reply.json()?;
    let identity = repository_identity(&repo, "path_with_namespace")?;
    if identity["id"] != source_id {
        return Err(ProviderError::invalid("head repository id mismatch"));
    }
    Ok(identity)
}
async fn get_target(t: &Transport, n: u64) -> Result<Value> {
    number(n)?;
    if is_github(t) {
        let data = t.get(&format!("/pulls/{n}"), &[]).await?;
        let mut status = github::status(&data, false)?;
        status["headRepository"] = if data["head"]["repo"].is_null() {
            Value::Null
        } else {
            repository_identity(&data["head"]["repo"], "full_name")?
        };
        Ok(status)
    } else {
        // Status and source project are read from the same MR snapshot.
        let data = t.get(&format!("/merge_requests/{n}"), &[]).await?;
        let mut status = gitlab::status(&data)?;
        status["headRepository"] = gitlab_head_repository(t, &data).await?;
        Ok(status)
    }
}
async fn list_by_head(t: &Transport, branch: &str) -> Result<Value> {
    if branch.is_empty() || branch.len() > 512 || branch.chars().any(char::is_control) {
        return Err(ProviderError::invalid("invalid head branch"));
    }
    let repo = t.get("", &[]).await?;
    let repo_id = provider_id(&repo, "id")?;
    let identity = repository_identity(
        &repo,
        if is_github(t) {
            "full_name"
        } else {
            "path_with_namespace"
        },
    )?;
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for page in 1..=MAX_PAGES {
        let head = if is_github(t) {
            format!("{}:{branch}", string(&repo["owner"], "login")?)
        } else {
            String::new()
        };
        let query = if is_github(t) {
            vec![
                ("state", "open"),
                ("head", head.as_str()),
                ("per_page", "100"),
            ]
        } else {
            vec![
                ("state", "opened"),
                ("source_branch", branch),
                ("per_page", "100"),
            ]
        };
        let mut query = query;
        let page_string = page.to_string();
        query.push(("page", &page_string));
        let reply = t
            .request(
                Method::GET,
                if is_github(t) {
                    "/pulls"
                } else {
                    "/merge_requests"
                },
                &query,
                None,
                false,
                None,
                false,
            )
            .await?;
        reply.check()?;
        let data: Value = serde_json::from_slice(&reply.bytes)
            .map_err(|_| ProviderError::invalid("invalid pull request list"))?;
        let items = array(&data)?;
        if items.len() > 100 {
            return Err(ProviderError::invalid("pull request page exceeds bounds"));
        }
        let next = continuation(&reply, page, items.len())?;
        for item in items {
            let item_id = provider_id(item, "id")?;
            if !seen.insert(item_id) {
                return Err(ProviderError::invalid("pull request pagination cycle"));
            }
            let same_repo = if is_github(t) {
                provider_id(&item["head"]["repo"], "id").ok().as_deref() == Some(repo_id.as_str())
            } else {
                provider_id(item, "source_project_id").ok().as_deref() == Some(repo_id.as_str())
            };
            let head_branch = if is_github(t) {
                &item["head"]["ref"]
            } else {
                &item["source_branch"]
            };
            let open = if is_github(t) {
                item["state"] == "open"
            } else {
                item["state"] == "opened"
            };
            if !same_repo || head_branch != branch || !open {
                continue;
            }
            if out.len() == OPEN_PR_LIMIT {
                return Ok(json!({"pullRequests":out,"truncated":true}));
            }
            let n = item[if is_github(t) { "number" } else { "iid" }]
                .as_u64()
                .ok_or_else(|| ProviderError::invalid("missing pull request number"))?;
            number(n)?;
            let head_sha = if is_github(t) {
                sha(&item["head"]["sha"])?
            } else {
                // An absent list SHA is not inferred from branch state.
                if item["sha"].is_null() {
                    sha(&item["diff_refs"]["head_sha"])?
                } else {
                    sha(&item["sha"])?
                }
            };
            out.push(json!({"number":n,"headSha":head_sha,"headRepository":identity}));
        }
        if !next {
            return Ok(json!({"pullRequests":out,"truncated":false}));
        }
    }
    Ok(json!({"pullRequests":out,"truncated":true}))
}
async fn resolve_tag(
    t: &Transport,
    tag: Option<String>,
    object_sha: Option<String>,
) -> Result<Value> {
    if tag.is_some() == object_sha.is_some() {
        return Err(ProviderError::invalid(
            "exactly one of tag or objectSha is required",
        ));
    }
    if !is_github(t) && object_sha.is_some() {
        return Err(ProviderError::invalid(
            "objectSha tag resolution is unsupported on GitLab",
        ));
    }
    if let Some(tag) = tag.as_deref() {
        if tag.is_empty() || tag.len() > 512 || tag.chars().any(char::is_control) {
            return Err(ProviderError::invalid("invalid tag"));
        }
        if !is_github(t) {
            let reply = t
                .request(
                    Method::GET,
                    &format!("/repository/tags/{}", segment(tag)?),
                    &[],
                    None,
                    false,
                    None,
                    false,
                )
                .await?;
            if reply.status.as_u16() == 404 {
                return Ok(json!({"status":"notFound"}));
            }
            let data = reply.json()?;
            let commit = sha(&data["commit"]["id"])?;
            let target = sha(&data["target"])?;
            return Ok(
                json!({"sha":commit,"annotated":target!=commit || data["message"].is_string()}),
            );
        }
    }
    let mut annotated = false;
    let mut peeled = 0;
    let mut object = if let Some(tag) = tag {
        let reply = t
            .request(
                Method::GET,
                &format!("/git/ref/tags/{}", segment(&tag)?),
                &[],
                None,
                false,
                None,
                false,
            )
            .await?;
        if reply.status.as_u16() == 404 {
            return Ok(json!({"status":"notFound"}));
        }
        let data = reply.json()?;
        data["object"].clone()
    } else {
        let object_sha = sha(&json!(object_sha.unwrap()))?;
        let reply = t
            .request(
                Method::GET,
                &format!("/git/tags/{object_sha}"),
                &[],
                None,
                false,
                None,
                false,
            )
            .await?;
        if reply.status.as_u16() == 404 {
            let reply = t
                .request(
                    Method::GET,
                    &format!("/git/commits/{object_sha}"),
                    &[],
                    None,
                    false,
                    None,
                    false,
                )
                .await?;
            if reply.status.as_u16() == 404 {
                return Ok(json!({"status":"notFound"}));
            }
            let data = reply.json()?;
            if sha(&data["sha"])? != object_sha {
                return Err(ProviderError::invalid("commit identity mismatch"));
            }
            return Ok(json!({"sha":object_sha,"annotated":false}));
        }
        let data = reply.json()?;
        if sha(&data["sha"])? != object_sha {
            return Err(ProviderError::invalid("tag object identity mismatch"));
        }
        annotated = true;
        peeled = 1;
        data["object"].clone()
    };
    let mut seen = HashSet::new();
    for _ in 0..=10 {
        let object_sha = sha(&object["sha"])?;
        match object["type"].as_str() {
            Some("commit") => return Ok(json!({"sha":object_sha,"annotated":annotated})),
            Some("tag") => {
                if peeled == 10 {
                    return Err(ProviderError::invalid("tag peel exceeds bounds"));
                }
                peeled += 1;
                if !seen.insert(object_sha.clone()) {
                    return Err(ProviderError::invalid("tag object cycle"));
                }
                let data = t.get(&format!("/git/tags/{object_sha}"), &[]).await?;
                if sha(&data["sha"])? != object_sha {
                    return Err(ProviderError::invalid("tag object identity mismatch"));
                }
                annotated = true;
                object = data["object"].clone();
            }
            _ => return Err(ProviderError::invalid("tag does not resolve to a commit")),
        }
    }
    Err(ProviderError::invalid("tag peel exceeds bounds"))
}
