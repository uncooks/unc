use std::io;
use std::path::Path;
use url::Url;

use crate::types::GitProviderKind;

pub(super) fn invalid(reason: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, reason)
}

/// The tokenless route handed to Git. Parse the authority as HTTPS directly:
/// parsing as HTTP first would erase an explicit port 80 during normalization.
pub fn effective_git_endpoint(value: &str) -> io::Result<String> {
    if value.is_empty()
        || value.len() > 4096
        || value.bytes().any(|b| b.is_ascii_control() || b == b' ')
        || value.contains('\\')
    {
        return Err(invalid("invalid repository endpoint"));
    }
    if value.starts_with('/') {
        if value.starts_with("//")
            || value.ends_with('/')
            || value.contains("/.") && value.split('/').any(|part| matches!(part, "." | ".."))
            || value[1..].contains("//")
            || Path::new(value).components().count() < 2
        {
            return Err(invalid("invalid absolute local repository path"));
        }
        return Ok(value.to_owned());
    }
    let (scheme, tail) = value
        .split_once("://")
        .ok_or_else(|| invalid("repository requires an HTTP(S) URL"))?;
    if !scheme.eq_ignore_ascii_case("https") && !scheme.eq_ignore_ascii_case("http") {
        return Err(invalid("repository requires an HTTP(S) URL"));
    }
    let (authority, path) = tail
        .split_once('/')
        .ok_or_else(|| invalid("repository URL has no path"))?;
    if authority.is_empty()
        || authority.ends_with(':')
        || tail.contains(['?', '#'])
        || path.trim_end_matches('/').is_empty()
    {
        return Err(invalid("invalid repository URL authority or path"));
    }
    for raw in path.trim_end_matches('/').split('/') {
        if raw.is_empty() || invalid_escape(raw.as_bytes()) {
            return Err(invalid("unsafe repository path segment"));
        }
        let decoded = percent_encoding::percent_decode_str(raw)
            .decode_utf8()
            .map_err(|_| invalid("invalid repository path encoding"))?;
        if matches!(decoded.as_ref(), "." | "..")
            || decoded.contains(['/', '\\'])
            || decoded.chars().any(char::is_control)
        {
            return Err(invalid("unsafe repository path segment"));
        }
    }
    let mut url = Url::parse(&format!("https://{authority}/{path}"))
        .map_err(|_| invalid("invalid repository URL"))?;
    if url.host_str().is_none() {
        return Err(invalid("repository URL has no host"));
    }
    url.set_password(None)
        .map_err(|_| invalid("invalid repository URL password"))?;
    url.set_username("")
        .map_err(|_| invalid("invalid repository URL userinfo"))?;
    Ok(url.into())
}

fn invalid_escape(bytes: &[u8]) -> bool {
    bytes.iter().enumerate().any(|(i, b)| {
        *b == b'%'
            && !bytes
                .get(i + 1..i + 3)
                .is_some_and(|s| s.iter().all(u8::is_ascii_hexdigit))
    })
}

/// Comparison key only; never give this path to a network client in place of
/// the exact verified route. Infer GitHub only at its supported public origin
/// so an unmarked legacy bucket still reserves all of that origin's aliases.
pub(super) fn endpoint_key(endpoint: &str) -> io::Result<String> {
    if endpoint.starts_with('/') {
        return Ok(format!("local:{endpoint}"));
    }
    let url = Url::parse(endpoint).map_err(|_| invalid("invalid effective Git endpoint"))?;
    let origin = url.origin().ascii_serialization();
    let path = url.path().trim_end_matches('/');
    let path = if path.to_ascii_lowercase().ends_with(".git") {
        &path[..path.len() - 4]
    } else {
        path
    };
    if path == "/" || path.is_empty() || path.ends_with('/') {
        return Err(invalid("repository has no name"));
    }
    if matches!(
        origin.as_str(),
        "https://github.com" | "https://www.github.com"
    ) {
        Ok(format!("https://github.com{}", path.to_ascii_lowercase()))
    } else {
        Ok(format!("{origin}{path}"))
    }
}

#[derive(Clone, Debug, Eq, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct RepoOwner {
    pub provider: GitProviderKind,
    pub forge_origin: String,
    pub repository_id: String,
}

/// A parsed transport route paired with the externally verified immutable
/// owner. Construction checks coordinate consistency, not live forge access.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RepoBinding {
    endpoint: String,
    endpoint_key: String,
    owner: RepoOwner,
}

impl RepoBinding {
    pub fn new(
        repo_url: &str,
        provider: GitProviderKind,
        forge_origin: &str,
        repository_id: &str,
    ) -> io::Result<Self> {
        let endpoint = effective_git_endpoint(repo_url)?;
        let url = Url::parse(&endpoint).map_err(|_| invalid("forge repository requires HTTPS"))?;
        let origin =
            Url::parse(forge_origin).map_err(|_| invalid("invalid verified forge origin"))?;
        let normalized_origin = origin.origin().ascii_serialization();
        let same_origin = url.origin() == origin.origin()
            || provider == GitProviderKind::Github
                && matches!(
                    url.origin().ascii_serialization().as_str(),
                    "https://github.com" | "https://www.github.com"
                )
                && matches!(
                    normalized_origin.as_str(),
                    "https://github.com" | "https://www.github.com"
                );
        if url.scheme() != "https"
            || origin.scheme() != "https"
            || origin.path() != "/"
            || !origin.username().is_empty()
            || origin.password().is_some()
            || origin.query().is_some()
            || origin.fragment().is_some()
            || !same_origin
            || provider == GitProviderKind::Github
                && !matches!(
                    normalized_origin.as_str(),
                    "https://github.com" | "https://www.github.com"
                )
            || repository_id.is_empty()
            || repository_id.len() > 20
            || repository_id.starts_with('0')
            || !repository_id.bytes().all(|b| b.is_ascii_digit())
        {
            return Err(invalid("unverified repository owner or origin mismatch"));
        }
        let forge_origin = if provider == GitProviderKind::Github
            && normalized_origin == "https://www.github.com"
        {
            "https://github.com".into()
        } else {
            normalized_origin
        };
        Ok(Self {
            endpoint_key: endpoint_key(&endpoint)?,
            endpoint,
            owner: RepoOwner {
                provider,
                forge_origin,
                repository_id: repository_id.into(),
            },
        })
    }

    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }
    pub fn endpoint_key(&self) -> &str {
        &self.endpoint_key
    }
    pub fn owner(&self) -> &RepoOwner {
        &self.owner
    }

    /// Explicit non-wire constructor for local repositories in runtime tests.
    pub fn local(path: &Path) -> io::Result<Self> {
        if !path.components().all(|p| {
            matches!(
                p,
                std::path::Component::RootDir | std::path::Component::Normal(_)
            )
        }) {
            return Err(invalid("invalid absolute local repository path"));
        }
        let endpoint = effective_git_endpoint(
            path.to_str()
                .ok_or_else(|| invalid("local repository path is not UTF-8"))?,
        )?;
        if !endpoint.starts_with('/') {
            return Err(invalid("invalid absolute local repository path"));
        }
        Ok(Self {
            endpoint_key: endpoint_key(&endpoint)?,
            owner: RepoOwner {
                provider: GitProviderKind::Gitlab,
                forge_origin: "local".into(),
                repository_id: "1".into(),
            },
            endpoint,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn effective_endpoint_preserves_explicit_port_and_at_in_path() {
        for (input, expected) in [
            (
                "http://forge.example.test/org/@api",
                "https://forge.example.test/org/@api",
            ),
            (
                "http://forge.example.test:80/org/@api",
                "https://forge.example.test:80/org/@api",
            ),
            (
                "http://forge.example.test:443/org/@api",
                "https://forge.example.test/org/@api",
            ),
            (
                "https://u:token@forge.example.test:8443/org/@api.git",
                "https://forge.example.test:8443/org/@api.git",
            ),
            ("/tmp/test@repo.git", "/tmp/test@repo.git"),
        ] {
            assert_eq!(effective_git_endpoint(input).unwrap(), expected);
        }
    }

    #[test]
    fn effective_endpoint_refuses_ambiguous_path_and_authority_inputs() {
        for input in [
            "https://example.test/a/%2e%2e/b",
            "https://example.test/a/%2Fb",
            "https://example.test/a/%5cb",
            "https://example.test/a/%",
            "https://example.test/a//b",
            "https://example.test/a?b",
            "https://example.test:/a/b",
            "https:///a/b",
            "file:///tmp/test.git",
            "/tmp/../other",
        ] {
            assert!(effective_git_endpoint(input).is_err(), "{input}");
        }
    }

    #[test]
    fn compare_provider_aliases_but_do_not_substitute_the_verified_transport_route() {
        let github = |url| {
            RepoBinding::new(url, GitProviderKind::Github, "https://github.com", "12").unwrap()
        };
        let a = github("https://www.github.com/Org/Repo.git");
        let b = github("http://github.com/org/repo/");
        assert_eq!(a.endpoint_key(), b.endpoint_key());
        assert_eq!(a.owner(), b.owner());
        assert_ne!(a.endpoint(), b.endpoint());
        let gitlab = |url| {
            RepoBinding::new(
                url,
                GitProviderKind::Gitlab,
                "https://forge.example.test",
                "12",
            )
            .unwrap()
        };
        assert_ne!(
            gitlab("https://forge.example.test/Org/Repo.git").endpoint_key(),
            gitlab("https://forge.example.test/org/repo/").endpoint_key(),
        );
        assert!(RepoBinding::new(
            "https://forge.example.test:80/a/b",
            GitProviderKind::Gitlab,
            "https://forge.example.test",
            "12"
        )
        .is_err());
    }
}
