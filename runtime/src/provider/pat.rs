//! Repository-specific evidence for the submitted personal token.
use super::transport::{id, segment, PatRequest, ProviderError, Reply, Transport};
use crate::types::{valid_git_pat_id, GitAuthScheme, GitProviderKind};
use chrono::{DateTime, NaiveDate, NaiveDateTime, SecondsFormat, Utc};
use serde::Serialize;
use serde_json::{json, Value};
use url::Url;

// Enable only after authenticated allowed/restricted policy controls verify the
// push-gated numeric collaborator endpoint on the deployed GitHub API.
pub(super) const GITHUB_PUBLIC_PROOF_ENABLED: bool = false;

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(
    tag = "denied",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub(super) enum Denial {
    CredentialRejected,
    RepositoryIdentityMismatch,
    WriteDenied,
    PublicWriteUnverified,
    MembershipExpired {
        repo_id: String,
        membership_expires_at: DateTime<Utc>,
    },
    Unverified,
    Transient,
}

impl Denial {
    pub(super) fn transport(error: ProviderError) -> Self {
        match error.class {
            "deadline" | "transient" => Self::Transient,
            _ => Self::Unverified,
        }
    }

    pub(super) fn value(self) -> Value {
        json!(self)
    }
}

type Proof<T> = std::result::Result<T, Denial>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Owner {
    user_id: String,
    login: String,
    email: Option<String>,
}

fn read_json(reply: &Reply) -> Proof<Value> {
    serde_json::from_slice(&reply.bytes).map_err(|_| Denial::Unverified)
}

fn positive_id(value: &Value, field: &str) -> Proof<String> {
    id(value, field)
        .ok()
        .filter(|value| valid_git_pat_id(value))
        .ok_or(Denial::Unverified)
}

fn owner(user: &Value, login_field: &str) -> Proof<Owner> {
    let login = user[login_field]
        .as_str()
        .filter(|login| {
            !login.is_empty()
                && login.len() <= 255
                && login
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
                && !matches!(*login, "." | "..")
        })
        .ok_or(Denial::Unverified)?;
    Ok(Owner {
        user_id: positive_id(user, "id")?,
        login: login.into(),
        email: user["email"]
            .as_str()
            .filter(|email| {
                !email.is_empty() && email.len() <= 254 && !email.chars().any(char::is_control)
            })
            .map(str::to_owned),
    })
}

/// Use one unambiguous HTTPS repository root. Reject URL spellings that the
/// parser could silently rewrite to a different path.
fn repository_url(raw: &str, provider: GitProviderKind) -> Proof<Url> {
    if raw.len() > 4096
        || raw.bytes().any(|b| b <= b' ' || b == 127)
        || raw.contains(['%', '\\', '?', '#', '@'])
    {
        return Err(Denial::Unverified);
    }
    let (_, parsed_path) = raw
        .strip_prefix("https://")
        .and_then(|stripped| stripped.split_once('/'))
        .filter(|(authority, _)| !authority.is_empty())
        .ok_or(Denial::Unverified)?;
    let path = parsed_path.strip_suffix('/').unwrap_or(parsed_path);
    let path = if path.to_ascii_lowercase().ends_with(".git") {
        &path[..path.len() - 4]
    } else {
        path
    };
    let parts: Vec<_> = path.split('/').collect();
    if parts.len() < 2
        || (provider == GitProviderKind::Github && parts.len() != 2)
        || parts.iter().any(|part| {
            part.is_empty()
                || matches!(*part, "." | "..")
                || !part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
        })
    {
        return Err(Denial::Unverified);
    }
    let mut url = Url::parse(raw).map_err(|_| Denial::Unverified)?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || url.path().strip_prefix('/') != Some(parsed_path)
    {
        return Err(Denial::Unverified);
    }
    if provider == GitProviderKind::Github {
        if !matches!(url.host_str(), Some("github.com" | "www.github.com")) || url.port().is_some()
        {
            return Err(Denial::Unverified);
        }
        url.set_host(Some("github.com"))
            .map_err(|_| Denial::Unverified)?;
    }
    url.set_path(&format!("/{path}"));
    Ok(url)
}

pub(super) fn validate_target(
    raw: &str,
    provider: GitProviderKind,
    auth_scheme: GitAuthScheme,
    expected: Option<&str>,
) -> Proof<()> {
    if !auth_scheme.matches_provider(provider)
        || auth_scheme == GitAuthScheme::GitlabOauth
        || expected.is_some_and(|id| !valid_git_pat_id(id))
    {
        return Err(Denial::Unverified);
    }
    repository_url(raw, provider)?;
    Ok(())
}

fn matches_path(provider: GitProviderKind, left: &str, right: &str) -> bool {
    if provider == GitProviderKind::Github {
        left.eq_ignore_ascii_case(right)
    } else {
        left == right
    }
}

fn verified_repository(
    t: &Transport,
    repo: &Value,
    expected: Option<&str>,
    url_field: &str,
    path_field: &str,
) -> Proof<(String, Url)> {
    let id = positive_id(repo, "id")?;
    if expected.is_some_and(|expected| id != expected) {
        return Err(Denial::RepositoryIdentityMismatch);
    }
    let requested = repository_url(t.repository_url.as_str(), t.provider)?;
    let returned = repository_url(
        repo[url_field].as_str().ok_or(Denial::Unverified)?,
        t.provider,
    )?;
    let slug = repo[path_field].as_str().ok_or(Denial::Unverified)?;
    if returned.origin() != requested.origin()
        || !matches_path(t.provider, returned.path(), requested.path())
        || !matches_path(t.provider, returned.path().trim_start_matches('/'), slug)
    {
        return Err(Denial::RepositoryIdentityMismatch);
    }
    Ok((id, returned))
}

fn success(
    t: &Transport,
    repo_id: String,
    repo_url: Url,
    owner: Owner,
    expires_at: Option<DateTime<Utc>>,
    membership_expires_at: Option<DateTime<Utc>>,
) -> Value {
    json!({
        "gitProvider": t.provider,
        "repoId": repo_id,
        "repoUrl": repo_url.as_str(),
        "owner": owner,
        "expiresAt": expires_at.map(|time| time.to_rfc3339_opts(SecondsFormat::Secs, true)),
        "membershipExpiresAt": membership_expires_at.map(|time| time.to_rfc3339_opts(SecondsFormat::Secs, true)),
    })
}

fn github_expiry(reply: &Reply) -> Option<DateTime<Utc>> {
    let raw = reply
        .headers
        .get("github-authentication-token-expiration")?
        .to_str()
        .ok()?;
    DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|date| date.with_timezone(&Utc))
        .or_else(|| {
            NaiveDateTime::parse_from_str(raw, "%Y-%m-%d %H:%M:%S UTC")
                .ok()
                .map(|date| date.and_utc())
        })
}

pub(super) async fn github(
    t: &Transport,
    expected: Option<&str>,
    public_proof: bool,
) -> Proof<Value> {
    if !t.is_classic_github_pat() {
        return Err(Denial::Unverified);
    }
    let user = t.pat_get("/user", true, PatRequest::Identity).await?;
    let user_expiry = github_expiry(&user);
    if user_expiry.is_some_and(|date| date <= Utc::now()) {
        return Err(Denial::CredentialRejected);
    }
    let owner = owner(&read_json(&user)?, "login")?;
    let reply = t.pat_get("", false, PatRequest::Repository).await?;
    let expires_at = user_expiry.into_iter().chain(github_expiry(&reply)).min();
    if expires_at.is_some_and(|date| date <= Utc::now()) {
        return Err(Denial::CredentialRejected);
    }
    let repo = read_json(&reply)?;
    let (repo_id, repo_url) = verified_repository(t, &repo, expected, "html_url", "full_name")?;
    if repo["archived"] == true || repo["disabled"] == true || repo["permissions"]["push"] == false
    {
        return Err(Denial::WriteDenied);
    }
    if repo["archived"] != false || repo["disabled"] != false {
        return Err(Denial::Unverified);
    }
    let public = match (repo["visibility"].as_str(), repo["private"].as_bool()) {
        (Some("public"), Some(false)) => true,
        (Some("private" | "internal"), Some(true)) => false,
        _ => return Err(Denial::Unverified),
    };
    // A confirmed public identity cannot retain a prior proof on the
    // strength of public metadata that omits its role or scope evidence.
    let missing_proof = if public {
        Denial::PublicWriteUnverified
    } else {
        Denial::Unverified
    };
    if repo["permissions"]["push"] != true {
        return Err(missing_proof);
    }
    let scopes = reply
        .headers
        .get("x-oauth-scopes")
        .or_else(|| user.headers.get("x-oauth-scopes"))
        .ok_or(missing_proof)?
        .to_str()
        .map_err(|_| Denial::Unverified)?;
    let has = |wanted| scopes.split(',').any(|scope| scope.trim() == wanted);
    if !(has("repo") || public && has("public_repo")) {
        return Err(Denial::WriteDenied);
    }
    if public {
        if !public_proof || !has("repo") || !has("read:org") {
            return Err(Denial::PublicWriteUnverified);
        }
        let login = segment(&owner.login).map_err(|_| Denial::Unverified)?;
        t.pat_get(
            &format!("/repositories/{repo_id}/collaborators/{login}"),
            true,
            PatRequest::PublicCollaborator,
        )
        .await?;
    }
    Ok(success(t, repo_id, repo_url, owner, expires_at, None))
}

fn gitlab_date(value: Option<&Value>) -> Proof<Option<DateTime<Utc>>> {
    match value {
        Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => NaiveDate::parse_from_str(raw, "%Y-%m-%d")
            .ok()
            .filter(|date| date.format("%Y-%m-%d").to_string() == *raw)
            .and_then(|date| date.and_hms_opt(0, 0, 0))
            .map(|date| Some(date.and_utc()))
            .ok_or(Denial::Unverified),
        _ => Err(Denial::Unverified),
    }
}

async fn get(t: &Transport, suffix: &str, root: bool, purpose: PatRequest) -> Proof<Value> {
    read_json(&t.pat_get(suffix, root, purpose).await?)
}

pub(super) async fn gitlab(t: &Transport, expected: Option<&str>) -> Proof<Value> {
    let user = get(t, "/user", true, PatRequest::Identity).await?;
    if user["bot"] != false {
        return Err(Denial::Unverified);
    }
    let owner = owner(&user, "username")?;
    let token = get(
        t,
        "/personal_access_tokens/self",
        true,
        PatRequest::Identity,
    )
    .await?;
    if positive_id(&token, "user_id")? != owner.user_id {
        return Err(Denial::Unverified);
    }
    if token["revoked"] == true || token["active"] == false {
        return Err(Denial::CredentialRejected);
    }
    if token["revoked"] != false || token["active"] != true {
        return Err(Denial::Unverified);
    }
    let expires_at = gitlab_date(token.get("expires_at"))?;
    if expires_at.is_some_and(|date| date <= Utc::now()) {
        return Err(Denial::CredentialRejected);
    }
    let scopes = token["scopes"].as_array().ok_or(Denial::Unverified)?;
    if scopes.iter().any(|scope| !scope.is_string()) || scopes.is_empty() {
        return Err(Denial::Unverified);
    }
    let has = |wanted| scopes.iter().any(|scope| scope.as_str() == Some(wanted));
    if !(has("api") || has("read_api") && has("write_repository")) {
        return Err(Denial::WriteDenied);
    }
    let repo = get(t, "", false, PatRequest::Repository).await?;
    let (repo_id, repo_url) =
        verified_repository(t, &repo, expected, "web_url", "path_with_namespace")?;
    if repo["archived"] == true || repo["repository_access_level"] == "disabled" {
        return Err(Denial::WriteDenied);
    }
    if repo["archived"] != false
        || !matches!(
            repo["repository_access_level"].as_str(),
            Some("private" | "enabled")
        )
    {
        return Err(Denial::Unverified);
    }
    let membership = get(
        t,
        &format!("/projects/{repo_id}/members/all/{}", owner.user_id),
        true,
        PatRequest::Identity,
    )
    .await?;
    if positive_id(&membership, "id")? != owner.user_id {
        return Err(Denial::Unverified);
    }
    match membership["access_level"].as_u64() {
        Some(30 | 40 | 50 | 60) => {}
        Some(0 | 5 | 10 | 15 | 20 | 25) => return Err(Denial::WriteDenied),
        _ => return Err(Denial::Unverified),
    }
    match membership["state"].as_str() {
        Some("active") => {}
        Some(
            "blocked"
            | "ldap_blocked"
            | "deactivated"
            | "banned"
            | "blocked_pending_approval"
            | "awaiting",
        ) => {
            return Err(Denial::WriteDenied);
        }
        _ => return Err(Denial::Unverified),
    }
    // GitLab's user state does not establish that the membership has a seat.
    // The base member response can omit the separate membership state.
    match membership.get("membership_state") {
        None => {}
        Some(state) => match state.as_str() {
            Some("active") => {}
            Some("awaiting") => return Err(Denial::WriteDenied),
            _ => return Err(Denial::Unverified),
        },
    }
    let member_expiry = gitlab_date(membership.get("expires_at"))?;
    if let Some(membership_expires_at) = member_expiry.filter(|date| *date <= Utc::now()) {
        return Err(Denial::MembershipExpired {
            repo_id,
            membership_expires_at,
        });
    }
    Ok(success(
        t,
        repo_id,
        repo_url,
        owner,
        expires_at,
        member_expiry,
    ))
}
