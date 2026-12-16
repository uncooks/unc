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

/// Repository identity attested by the already authenticated provider response.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RepositoryObservation {
    pub git_provider: GitProviderKind,
    pub repo_id: String,
    pub repo_url: Url,
}

fn observed_repository(
    t: &Transport,
    repo: &Value,
    url_field: &str,
    path_field: &str,
    host_inventory: bool,
) -> Proof<RepositoryObservation> {
    let requested = if host_inventory {
        t.repository_url.clone()
    } else {
        repository_url(t.repository_url.as_str(), t.provider)?
    };
    let returned = repository_url(
        repo[url_field].as_str().ok_or(Denial::Unverified)?,
        t.provider,
    )?;
    let slug = repo[path_field].as_str().ok_or(Denial::Unverified)?;
    if returned.origin() != requested.origin()
        || (!host_inventory && !matches_path(t.provider, returned.path(), requested.path()))
        || !matches_path(t.provider, returned.path().trim_start_matches('/'), slug)
    {
        return Err(Denial::RepositoryIdentityMismatch);
    }
    let repo_id = positive_id(repo, "id")?;
    t.remaining().map_err(Denial::transport)?;
    Ok(RepositoryObservation {
        git_provider: t.provider,
        repo_id,
        repo_url: returned,
    })
}

pub(super) fn gitlab_observation(
    t: &Transport,
    project: &Value,
    strict: bool,
) -> Proof<Option<RepositoryObservation>> {
    // Held inventories also attest routes reached via group membership.
    // The held page checks direct membership classification independently.
    if !strict {
        let access = &project["permissions"]["project_access"];
        if access.is_null() || access["access_level"] == 0 {
            return Ok(None);
        }
        access["access_level"].as_u64().ok_or(Denial::Unverified)?;
    }
    observed_repository(t, project, "web_url", "path_with_namespace", true).map(Some)
}

pub(super) fn verified_repository(
    t: &Transport,
    repo: &Value,
    expected: Option<&str>,
    url_field: &str,
    path_field: &str,
    observed: &mut Option<RepositoryObservation>,
) -> Proof<(String, Url)> {
    let evidence = observed_repository(t, repo, url_field, path_field, false)?;
    let mismatch = expected.is_some_and(|expected| evidence.repo_id != expected);
    let route = (evidence.repo_id.clone(), evidence.repo_url.clone());
    *observed = Some(evidence);
    if mismatch {
        return Err(Denial::RepositoryIdentityMismatch);
    }
    Ok(route)
}

pub(super) fn denied_value(denial: Denial, observation: Option<RepositoryObservation>) -> Value {
    let mut value = denial.value();
    if let Some(observation) = observation {
        value["repositoryObservation"] = json!(observation);
    }
    value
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
    observed: &mut Option<RepositoryObservation>,
    deadline: Option<&mut Option<Value>>,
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
    let repo = read_json(&reply);
    let verified = repo
        .as_ref()
        .map_err(|_| Denial::Unverified)
        .and_then(|repo| verified_repository(t, repo, expected, "html_url", "full_name", observed));
    if let Some(deadline) = deadline {
        for response in [&user, &reply] {
            let count = response
                .headers
                .get_all("github-authentication-token-expiration")
                .iter()
                .count();
            if count > 1 || (count == 1 && github_expiry(response).is_none()) {
                return Err(Denial::Unverified);
            }
        }
        *deadline = Some(json!(
            expires_at.map(|time| time.to_rfc3339_opts(SecondsFormat::Secs, true))
        ));
    }
    if expires_at.is_some_and(|date| date <= Utc::now()) {
        return Err(Denial::CredentialRejected);
    }
    let repo = repo?;
    let (repo_id, repo_url) = verified?;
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

pub(super) fn gitlab_date(value: Option<&Value>) -> Proof<Option<DateTime<Utc>>> {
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

#[derive(Clone, PartialEq, Eq)]
struct GitlabGroup {
    id: String,
    path: String,
    parent_id: Option<String>,
}

impl GitlabGroup {
    fn parse(value: &Value, path: &str) -> Proof<Self> {
        if value["full_path"] != path {
            return Err(Denial::Unverified);
        }
        let parent_id = match (value.get("parent_id"), path.rsplit_once('/')) {
            (Some(Value::Null), None) => None,
            (Some(_), Some(_)) => Some(positive_id(value, "parent_id")?),
            _ => return Err(Denial::Unverified),
        };
        Ok(Self {
            id: positive_id(value, "id")?,
            path: path.into(),
            parent_id,
        })
    }
}

#[derive(PartialEq, Eq)]
enum GitlabNamespace {
    Group(GitlabGroup),
    User(String),
}

#[derive(PartialEq, Eq)]
struct GitlabProject {
    id: String,
    url: Url,
    namespace: GitlabNamespace,
    repository_private: bool,
}

async fn gitlab_project(
    t: &Transport,
    expected: Option<&str>,
    observed: &mut Option<RepositoryObservation>,
) -> Proof<GitlabProject> {
    let repo = get(t, "", false, PatRequest::Repository).await?;
    let (id, url) = verified_repository(
        t,
        &repo,
        expected,
        "web_url",
        "path_with_namespace",
        observed,
    )?;
    if repo["archived"] == true || repo["repository_access_level"] == "disabled" {
        return Err(Denial::WriteDenied);
    }
    if repo["archived"] != false {
        return Err(Denial::Unverified);
    }
    let repository_private = match repo["repository_access_level"].as_str() {
        Some("private") => true,
        Some("enabled") => false,
        _ => return Err(Denial::Unverified),
    };
    let (path, _) = url
        .path()
        .trim_start_matches('/')
        .rsplit_once('/')
        .ok_or(Denial::Unverified)?;
    let namespace = &repo["namespace"];
    let namespace = match namespace["kind"].as_str() {
        Some("group") => GitlabNamespace::Group(GitlabGroup::parse(namespace, path)?),
        Some("user") if !path.contains('/') && namespace["full_path"] == path => {
            GitlabNamespace::User(positive_id(namespace, "id")?)
        }
        _ => return Err(Denial::Unverified),
    };
    Ok(GitlabProject {
        id,
        url,
        namespace,
        repository_private,
    })
}

fn gitlab_role(member: &Value, user_id: &str) -> Proof<u64> {
    if positive_id(member, "id")? != user_id {
        return Err(Denial::Unverified);
    }
    match member["access_level"].as_u64() {
        Some(role @ (0 | 5 | 10 | 15 | 20 | 25 | 30 | 40 | 50 | 60)) => Ok(role),
        _ => Err(Denial::Unverified),
    }
}

async fn gitlab_effective_role(t: &Transport, project_id: &str, user_id: &str) -> Proof<u64> {
    let member = get(
        t,
        &format!("/projects/{project_id}/members/all/{user_id}"),
        true,
        PatRequest::Identity,
    )
    .await?;
    let role = gitlab_role(&member, user_id)?;
    match member["state"].as_str() {
        Some("active") => Ok(role),
        Some(
            "blocked"
            | "ldap_blocked"
            | "deactivated"
            | "banned"
            | "blocked_pending_approval"
            | "awaiting",
        ) => Err(Denial::WriteDenied),
        _ => Err(Denial::Unverified),
    }
}

#[derive(PartialEq, Eq)]
struct GitlabGrant {
    source: String,
    ancestors: Vec<GitlabGroup>,
    role: u64,
    created_at: DateTime<Utc>,
    expiry: Option<DateTime<Utc>>,
    // The base member response can omit this separate EE seat state.
    awaiting: Option<bool>,
}

impl GitlabGrant {
    fn is_live(&self, now: DateTime<Utc>) -> bool {
        self.awaiting != Some(true) && self.expiry.is_none_or(|date| date > now)
    }
}

const GITLAB_DEVELOPER: u64 = 30;

enum GitlabGrantLookup {
    Grant(GitlabGrant),
    NotQualified,
    Inaccessible,
}

async fn gitlab_grant(
    t: &Transport,
    scope: &str,
    id: &str,
    ancestors: &[GitlabGroup],
    user_id: &str,
    effective_role: u64,
) -> Proof<GitlabGrantLookup> {
    let source = format!("/{scope}/{id}/members/{user_id}");
    let reply = t
        .pat_get(&source, true, PatRequest::GitlabDirectMember)
        .await?;
    match reply.status.as_u16() {
        403 => return Ok(GitlabGrantLookup::Inaccessible),
        404 => return Ok(GitlabGrantLookup::NotQualified),
        _ => {}
    }
    let member = read_json(&reply)?;
    let role = gitlab_role(&member, user_id)?;
    if role < GITLAB_DEVELOPER {
        return Ok(GitlabGrantLookup::NotQualified);
    }
    if role > effective_role || member["state"] != "active" {
        return Err(Denial::Unverified);
    }
    let awaiting = match member.get("membership_state") {
        None => None,
        Some(value) => match value.as_str() {
            Some("active") => Some(false),
            Some("awaiting") => Some(true),
            _ => return Err(Denial::Unverified),
        },
    };
    let created_at = member["created_at"]
        .as_str()
        .and_then(|date| DateTime::parse_from_rfc3339(date).ok())
        .ok_or(Denial::Unverified)?
        .to_utc();
    Ok(GitlabGrantLookup::Grant(GitlabGrant {
        source,
        ancestors: ancestors.to_vec(),
        role,
        created_at,
        expiry: gitlab_date(member.get("expires_at"))?,
        awaiting,
    }))
}

#[derive(Default)]
struct GitlabGrantChoices {
    live: Option<GitlabGrant>,
    inactive: Option<GitlabGrant>,
    uncertain: bool,
}

impl GitlabGrantChoices {
    /// An undated live grant is already the longest proof possible.
    fn observe(&mut self, lookup: GitlabGrantLookup, now: DateTime<Utc>) -> Option<GitlabGrant> {
        match lookup {
            GitlabGrantLookup::Grant(grant) if grant.is_live(now) => {
                if grant.expiry.is_none() {
                    return Some(grant);
                }
                if self
                    .live
                    .as_ref()
                    .is_none_or(|best| grant.expiry > best.expiry)
                {
                    self.live = Some(grant);
                }
            }
            GitlabGrantLookup::Grant(grant) => {
                self.uncertain |= self.inactive.replace(grant).is_some();
            }
            GitlabGrantLookup::Inaccessible => self.uncertain = true,
            GitlabGrantLookup::NotQualified => {}
        }
        None
    }

    fn select(self) -> Proof<GitlabGrant> {
        // An inaccessible alternate source cannot negate a proved live grant,
        // but it also cannot turn an inactive grant into definitive denial.
        self.live
            .or(self.inactive.filter(|_| !self.uncertain))
            .ok_or(Denial::Unverified)
    }
}

async fn gitlab_select_grant(
    t: &Transport,
    project: &GitlabProject,
    user_id: &str,
    role: u64,
    bot: Option<&crate::types::ExpectedBotGrant>,
) -> Proof<GitlabGrant> {
    let now = Utc::now();
    let mut choices = GitlabGrantChoices::default();
    if bot.is_none_or(|b| matches!(b.kind, crate::types::GitlabNamespaceKind::Project)) {
        if bot.is_some_and(|b| b.path != project.url.path().trim_matches('/').to_lowercase()) {
            return Err(Denial::Unverified);
        }
        let direct = gitlab_grant(t, "projects", &project.id, &[], user_id, role).await?;
        if let Some(grant) = choices.observe(direct, now) {
            return Ok(grant);
        }
        if bot.is_some() {
            return choices.select();
        }
    }
    if let GitlabNamespace::Group(group) = &project.namespace {
        const MAX_GROUPS: usize = 20;
        let mut ancestors = vec![group.clone()];
        loop {
            let group = ancestors.last().ok_or(Denial::Unverified)?;
            if bot.is_none_or(|b| b.path == group.path.to_lowercase()) {
                let lookup =
                    gitlab_grant(t, "groups", &group.id, &ancestors, user_id, role).await?;
                if let Some(grant) = choices.observe(lookup, now) {
                    return Ok(grant);
                }
                if bot.is_some() {
                    return choices.select();
                }
            }
            let Some(parent_id) = &group.parent_id else {
                break;
            };
            if ancestors.len() >= MAX_GROUPS || ancestors.iter().any(|g| &g.id == parent_id) {
                return Err(Denial::Unverified);
            }
            let (path, _) = group.path.rsplit_once('/').ok_or(Denial::Unverified)?;
            let reply = t
                .pat_get(
                    &format!("/groups/{parent_id}"),
                    true,
                    PatRequest::GitlabGroup,
                )
                .await?;
            if matches!(reply.status.as_u16(), 403 | 404) {
                choices.uncertain = true;
                break;
            }
            let parent = GitlabGroup::parse(&read_json(&reply)?, path)?;
            if &parent.id != parent_id {
                return Err(Denial::Unverified);
            }
            ancestors.push(parent);
        }
    }
    choices.select()
}

pub(super) async fn gitlab_token(
    t: &Transport,
    user_id: &str,
) -> Proof<(Option<DateTime<Utc>>, bool)> {
    let token = get(
        t,
        "/personal_access_tokens/self",
        true,
        PatRequest::Identity,
    )
    .await?;
    if positive_id(&token, "user_id")? != user_id {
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
    Ok((
        expires_at,
        has("api") || has("read_api") && has("write_repository"),
    ))
}

pub(super) async fn gitlab(
    t: &Transport,
    expected: Option<&str>,
    bot: Option<&crate::types::ExpectedBotGrant>,
    observed: &mut Option<RepositoryObservation>,
) -> Proof<Value> {
    let user = get(t, "/user", true, PatRequest::Identity).await?;
    if user["bot"] != bot.is_some()
        || bot.is_some_and(|b| {
            expected.is_none() || positive_id(&user, "id").ok().as_ref() != Some(&b.user_id)
        })
    {
        return Err(Denial::Unverified);
    }
    let owner = owner(&user, "username")?;
    let (expires_at, can_push) = gitlab_token(t, &owner.user_id).await?;
    if !can_push {
        return Err(Denial::WriteDenied);
    }
    let project = gitlab_project(t, expected, observed).await?;
    let role = gitlab_effective_role(t, &project.id, &owner.user_id).await?;
    if role < GITLAB_DEVELOPER {
        return Err(Denial::WriteDenied);
    }
    // /members/all can combine effective access_level with another row's
    // state and expiry. Only direct project/ancestor rows attest a grant.
    let select = || gitlab_select_grant(t, &project, &owner.user_id, role, bot);
    let grant = select().await?;
    if gitlab_project(t, Some(&project.id), observed).await? != project
        || gitlab_effective_role(t, &project.id, &owner.user_id).await? != role
        || select().await? != grant
    {
        return Err(Denial::Unverified);
    }
    let now = Utc::now();
    if expires_at.is_some_and(|date| date <= now) {
        return Err(Denial::CredentialRejected);
    }
    if grant.awaiting == Some(true) {
        return Err(Denial::WriteDenied);
    }
    if let Some(membership_expires_at) = grant.expiry.filter(|date| *date <= now) {
        return Err(Denial::MembershipExpired {
            repo_id: project.id,
            membership_expires_at,
        });
    }
    Ok(success(
        t,
        project.id,
        project.url,
        owner,
        expires_at,
        grant.expiry,
    ))
}
