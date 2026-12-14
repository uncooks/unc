//! OpenCode provider-scoped model families.
//!
//! OpenCode advertises raw `<provider>/<model>` ids, and one family appears
//! under many providers (`anthropic/claude-opus-5-5`,
//! `github-copilot/claude-opus-5.5`, `openrouter/anthropic/claude-opus-5.5`).
//! A bare `opus` alias would be ambiguous, so every alias keeps the id's
//! scope: everything before the last `/`. `anthropic/opus` resolves to the
//! newest `anthropic/claude-opus-*`, `openrouter/anthropic/opus` to the newest
//! `openrouter/anthropic/claude-opus-*`.
//!
//! Families come from the model name. models.dev's own `family` field tags
//! `gpt-5.6` as `gpt-sol` and `gpt-5.2-chat-latest` as `gpt-codex`, so it
//! cannot pick a resolution target.
//!
//! Tiers come from the model name too: Claude and GPT names take the native
//! adapters' family tiers, other labs a curated name table ([`NAME_TIERS`]).
//! Names the table does not cover stay unclassified.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;

use crate::types::{ModelEntry, ModelTier};

/// One `/provider` model before family grouping. `release_date` is the
/// models.dev `YYYY-MM-DD` string; it breaks ties between equal versions.
#[derive(Debug, Clone)]
pub struct ProviderModel {
    pub entry: ModelEntry,
    pub release_date: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum Pattern {
    Claude,
    Gpt,
    Glm,
}

fn numeric(version: &str) -> bool {
    version
        .split('.')
        .all(|n| !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit()))
}

/// `claude-<family>-<version>`, version components joined by `-` or `.`.
/// A trailing eight-digit release date is not part of the version.
fn claude(name: &str) -> Option<(String, String)> {
    let family = super::claude_models::family_of(name)?;
    let rest = name.strip_prefix(&format!("claude-{family}-"))?;
    let mut components: Vec<_> = rest.split('-').collect();
    if components.len() > 1
        && components
            .last()
            .is_some_and(|n| n.len() == 8 && n.bytes().all(|c| c.is_ascii_digit()))
    {
        components.pop();
    }
    if !components.iter().all(|c| numeric(c)) {
        return None;
    }
    Some((family.to_string(), components.join(".")))
}

/// `glm-<dotted version>` is family `glm`; `glm-<version>-<suffix>` is family
/// `glm-<suffix>` (`glm-flash`, `glm-turbo`), since those are separate model
/// lines. `glm-4.5v` and hyphenated `glm-5-3` are left standalone.
fn glm(name: &str) -> Option<(String, String)> {
    let rest = name.strip_prefix("glm-")?;
    let (version, family) = match rest.split_once('-') {
        Some((version, suffix))
            if !suffix.is_empty() && suffix.bytes().all(|c| c.is_ascii_alphabetic()) =>
        {
            (version, format!("glm-{suffix}"))
        }
        Some(_) => return None,
        None => (rest, "glm".to_string()),
    };
    numeric(version).then(|| (family, version.to_string()))
}

fn parse(name: &str) -> Option<(Pattern, String, String)> {
    if let Some((family, version)) = claude(name) {
        return Some((Pattern::Claude, family, version));
    }
    if let Some((family, version)) = super::codex_models::family_version(name) {
        return Some((Pattern::Gpt, family.to_string(), version.to_string()));
    }
    glm(name).map(|(family, version)| (Pattern::Glm, family, version))
}

/// Name patterns for labs without a native adapter, matched against the
/// lowercased model name (the id after its last `/`). `{V}` is a version of
/// digits joined by `.` or `-`. Lite, image, vision and serving-speed variants
/// are left out on purpose: they are not the lab's general model of that tier.
const NAME_TIER_PATTERNS: &[(&str, ModelTier)] = &[
    (
        r"^deepseek-(?:v{V}-)?pro(?:-\d+|-latest)?$",
        ModelTier::Deep,
    ),
    (
        r"^deepseek-(?:v{V}-)?flash(?:-\d+|-latest)?$",
        ModelTier::Fast,
    ),
    (r"^glm-{V}$", ModelTier::Deep),
    (r"^glm-latest$", ModelTier::Deep),
    (r"^glm-{V}-(?:flash|flashx|air)$", ModelTier::Fast),
    (r"^glm-flash-latest$", ModelTier::Fast),
    (r"^kimi-k3(?:[.-]\d+)?(?:-pro)?$", ModelTier::Deep),
    (r"^kimi-k2(?:[.-]\d+)?(?:-code)?$", ModelTier::Fast),
    (r"^qwen-?{V}-max(?:-\d+|-preview|-prime)?$", ModelTier::Deep),
    (r"^qwen-?{V}-(?:flash|plus)$", ModelTier::Fast),
    (r"^minimax-m{V}$", ModelTier::Deep),
    (r"^minimax-m{V}-flash$", ModelTier::Fast),
    (r"^mimo-v{V}-pro$", ModelTier::Deep),
    (r"^mimo-v{V}-flash$", ModelTier::Fast),
    (r"^gemini-{V}-pro(?:-preview)?$", ModelTier::Deep),
    (r"^gemini-pro-latest$", ModelTier::Deep),
    (r"^gemini-{V}-flash(?:-preview)?$", ModelTier::Fast),
    (r"^gemini-flash-latest$", ModelTier::Fast),
    (r"^grok-{V}$", ModelTier::Deep),
    (r"^grok-{V}-fast$", ModelTier::Fast),
];

static NAME_TIERS: LazyLock<Vec<(Regex, ModelTier)>> = LazyLock::new(|| {
    NAME_TIER_PATTERNS
        .iter()
        .map(|(pattern, tier)| {
            let pattern = pattern.replace("{V}", r"\d+(?:[.-]\d+)*");
            (Regex::new(&pattern).expect("valid tier pattern"), *tier)
        })
        .collect()
});

/// Tier of one OpenCode model name, without its provider scope.
fn tier_of(name: &str) -> Option<ModelTier> {
    let name = name.to_ascii_lowercase();
    match parse(&name) {
        Some((Pattern::Claude, family, _)) => super::claude_models::tier_of(&family),
        Some((Pattern::Gpt, family, _)) => super::codex_models::tier_of(&family),
        _ => NAME_TIERS
            .iter()
            .find(|(pattern, _)| pattern.is_match(&name))
            .map(|(_, tier)| *tier),
    }
}

fn version_key(version: &str) -> Vec<u64> {
    version
        .split('.')
        .map(|v| v.parse().unwrap_or(u64::MAX))
        .collect()
}

#[derive(Default)]
struct Group {
    patterns: HashSet<Pattern>,
    members: Vec<usize>,
}

/// Every family (alias, then members newest first) in provider order, then
/// the standalone ids in provider order. Families lead so the catalog cap
/// reserves each alias together with its target.
///
/// Newest is the highest numeric version, then the latest release date, then
/// the descending exact id. No alias is built when its id is already a real
/// model id, or when two name patterns claim it within one scope; those
/// members stay standalone.
pub fn advertised_from(models: Vec<ProviderModel>) -> Vec<ModelEntry> {
    let mut seen = HashSet::new();
    let models: Vec<ProviderModel> = models
        .into_iter()
        .filter(|m| seen.insert(m.entry.id.clone()))
        .map(|mut m| {
            let name = m.entry.id.rsplit('/').next().unwrap_or_default();
            m.entry.tier = tier_of(name);
            m
        })
        .collect();

    let mut parsed: Vec<Option<(String, String)>> = vec![None; models.len()];
    let mut order: Vec<String> = Vec::new();
    let mut groups: HashMap<String, Group> = HashMap::new();
    for (index, model) in models.iter().enumerate() {
        let Some((scope, name)) = model.entry.id.rsplit_once('/') else {
            continue;
        };
        if scope.is_empty() {
            continue;
        }
        let Some((pattern, family, version)) = parse(name) else {
            continue;
        };
        let alias = format!("{scope}/{family}");
        let group = groups.entry(alias.clone()).or_insert_with(|| {
            order.push(alias.clone());
            Group::default()
        });
        group.patterns.insert(pattern);
        group.members.push(index);
        parsed[index] = Some((alias, version));
    }

    let mut grouped = vec![false; models.len()];
    let mut out = Vec::new();
    for alias in order {
        let group = &groups[&alias];
        if group.patterns.len() > 1 || seen.contains(&alias) {
            continue;
        }
        let mut members = group.members.clone();
        let version = |i: usize| parsed[i].as_ref().map(|(_, v)| v.as_str()).unwrap();
        members.sort_by(|&a, &b| {
            version_key(version(b))
                .cmp(&version_key(version(a)))
                .then_with(|| models[b].release_date.cmp(&models[a].release_date))
                .then_with(|| models[b].entry.id.cmp(&models[a].entry.id))
        });
        let newest = &models[members[0]].entry;
        out.push(ModelEntry {
            id: alias.clone(),
            family: Some(alias.clone()),
            version: Some(version(members[0]).to_string()),
            label: None,
            resolves_to: Some(newest.id.clone()),
            ..newest.clone()
        });
        for index in members {
            grouped[index] = true;
            out.push(ModelEntry {
                family: Some(alias.clone()),
                version: Some(version(index).to_string()),
                ..models[index].entry.clone()
            });
        }
    }
    out.extend(
        models
            .into_iter()
            .zip(grouped)
            .filter(|(_, grouped)| !grouped)
            .map(|(model, _)| model.entry),
    );
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model(id: &str, release: Option<&str>) -> ProviderModel {
        ProviderModel {
            entry: ModelEntry {
                tier: None,
                id: id.into(),
                family: None,
                version: None,
                label: None,
                resolves_to: None,
                context_length: None,
                output_limit: None,
                efforts: Vec::new(),
            },
            release_date: release.map(Into::into),
        }
    }

    fn find<'a>(models: &'a [ModelEntry], id: &str) -> &'a ModelEntry {
        models
            .iter()
            .find(|m| m.id == id)
            .unwrap_or_else(|| panic!("{id} missing"))
    }

    #[test]
    fn names_classify_into_tiers() {
        use ModelTier::{Deep, Fast, Frontier};
        for (name, expected) in [
            ("claude-fable-5", Some(Frontier)),
            ("claude-opus-5.5", Some(Deep)),
            ("Claude-Opus-4-5-20251101", Some(Deep)),
            ("claude-sonnet-4.6", Some(Fast)),
            ("claude-haiku-4-5", None),
            ("claude-3-opus-20240229", None),
            ("gpt-6-astra", Some(Frontier)),
            ("gpt-6.1-sol", Some(Deep)),
            ("gpt-5.6-terra", Some(Fast)),
            ("gpt-6-luna", None),
            ("gpt-5.5", None),
            ("deepseek-v4-pro", Some(Deep)),
            ("deepseek-v4-pro-0813", Some(Deep)),
            ("deepseek-pro-latest", Some(Deep)),
            ("DeepSeek-V4.1-Flash", Some(Fast)),
            ("deepseek-v4-1-flash-1017", Some(Fast)),
            ("deepseek-v4-flash-vision-exp", None),
            ("deepseek-v4.1-flash-fast", None),
            ("glm-5.3", Some(Deep)),
            ("glm-5-3", Some(Deep)),
            ("glm-latest", Some(Deep)),
            ("glm-5.3-flash", Some(Fast)),
            ("glm-5.3-flashx", Some(Fast)),
            ("glm-4.5-air", Some(Fast)),
            ("glm-flash-latest", Some(Fast)),
            ("glm-5.3-flashx-legal", None),
            ("glm-4.5v", None),
            ("kimi-k3", Some(Deep)),
            ("kimi-k3.1-pro", Some(Deep)),
            ("kimi-k3.1-pro-highspeed", None),
            ("kimi-k3-fast", None),
            ("kimi-k2.7-code", Some(Fast)),
            ("kimi-k2-thinking", None),
            ("qwen3.8-max", Some(Deep)),
            ("qwen3.8-max-0902", Some(Deep)),
            ("qwen3.8-max-prime", Some(Deep)),
            ("qwen3.8-flash", Some(Fast)),
            ("qwen3.7-plus", Some(Fast)),
            ("qwen3.8-27b", None),
            ("qwen3.8-omni-flash", None),
            ("minimax-m3", Some(Deep)),
            ("minimax-m3.1-flash", Some(Fast)),
            ("minimax-m3p1-flash", None),
            ("mimo-v2.6-pro", Some(Deep)),
            ("mimo-v2.6-flash", Some(Fast)),
            ("mimo-v2.6-pro-ultraspeed", None),
            ("gemini-3.1-pro-preview", Some(Deep)),
            ("gemini-pro-latest", Some(Deep)),
            ("gemini-3.8-flash", Some(Fast)),
            ("gemini-flash-latest", Some(Fast)),
            ("gemini-3.5-flash-lite", None),
            ("gemini-3.1-flash-image", None),
            ("grok-4.7", Some(Deep)),
            ("grok-4-7", Some(Deep)),
            ("grok-4.7-fast", Some(Fast)),
            ("grok-latest", None),
            ("llama-4-maverick", None),
        ] {
            assert_eq!(tier_of(name), expected, "{name}");
        }
    }

    #[test]
    fn every_provider_scope_tiers_its_models_and_aliases() {
        let models = advertised_from(vec![
            model("anthropic/claude-opus-5-5", Some("2026-09-22")),
            model("openrouter/anthropic/claude-sonnet-5.5", Some("2026-09-28")),
            model("openai/gpt-6.1-sol", Some("2026-09-29")),
            model("deepseek/deepseek-v4-pro", Some("2026-08-13")),
            model("zai-coding-plan/glm-5.3-flash", Some("2026-08-26")),
            model("zai-coding-plan/glm-5.3-flashx-legal", None),
        ]);
        for (id, expected) in [
            ("anthropic/opus", Some(ModelTier::Deep)),
            ("anthropic/claude-opus-5-5", Some(ModelTier::Deep)),
            ("openrouter/anthropic/sonnet", Some(ModelTier::Fast)),
            ("openai/sol", Some(ModelTier::Deep)),
            ("deepseek/deepseek-v4-pro", Some(ModelTier::Deep)),
            ("zai-coding-plan/glm-flash", Some(ModelTier::Fast)),
            ("zai-coding-plan/glm-5.3-flashx-legal", None),
        ] {
            assert_eq!(find(&models, id).tier, expected, "{id}");
        }
    }

    #[test]
    fn names_parse_into_families_and_versions() {
        let cases = [
            ("claude-opus-4-5", Some((Pattern::Claude, "opus", "4.5"))),
            ("claude-opus-4.7", Some((Pattern::Claude, "opus", "4.7"))),
            (
                "claude-opus-4-5-20251101",
                Some((Pattern::Claude, "opus", "4.5")),
            ),
            (
                "claude-opus-4-20250514",
                Some((Pattern::Claude, "opus", "4")),
            ),
            ("gpt-6.1-sol", Some((Pattern::Gpt, "sol", "6.1"))),
            ("gpt-5.3-codex", Some((Pattern::Gpt, "codex", "5.3"))),
            ("glm-5.3", Some((Pattern::Glm, "glm", "5.3"))),
            ("glm-5.3-flash", Some((Pattern::Glm, "glm-flash", "5.3"))),
            ("glm-5-turbo", Some((Pattern::Glm, "glm-turbo", "5"))),
            ("claude-3-opus-20240229", None),
            ("claude-opus-latest", None),
            ("claude-haiku-4-5@20251001", None),
            ("gpt-5.5", None),
            ("gpt-5.1-codex-max", None),
            ("gpt-5.2-chat-latest", None),
            ("glm-4.5v", None),
            ("glm-5-3", None),
            ("glm-latest", None),
            ("gemini-2.5-pro", None),
        ];
        for (name, expected) in cases {
            let got = parse(name);
            let got = got.as_ref().map(|(p, f, v)| (*p, f.as_str(), v.as_str()));
            assert_eq!(got, expected, "{name}");
        }
    }

    #[test]
    fn each_provider_scope_gets_its_own_family_resolving_to_its_newest_member() {
        let models = advertised_from(vec![
            model("anthropic/claude-opus-4-5", Some("2025-11-24")),
            model("anthropic/claude-opus-5-5", Some("2026-09-22")),
            model("anthropic/claude-opus-5", Some("2026-07-24")),
            model("github-copilot/claude-opus-4.8", Some("2026-05-28")),
            model("github-copilot/claude-opus-5", Some("2026-07-24")),
            model("openrouter/anthropic/claude-opus-5.5", Some("2026-09-22")),
            model(
                "openrouter/~anthropic/claude-opus-latest",
                Some("2026-04-21"),
            ),
            model("openai/gpt-6-sol", Some("2026-09-22")),
            model("openai/gpt-6.1-sol", Some("2026-09-29")),
            model("openai/gpt-5.5", Some("2026-04-23")),
            model("zai-coding-plan/glm-5.2", Some("2026-06-13")),
            model("zai-coding-plan/glm-5.3", Some("2026-08-14")),
            model("zai-coding-plan/glm-5.3-flash", Some("2026-08-26")),
        ]);
        for (alias, target) in [
            ("anthropic/opus", "anthropic/claude-opus-5-5"),
            ("github-copilot/opus", "github-copilot/claude-opus-5"),
            (
                "openrouter/anthropic/opus",
                "openrouter/anthropic/claude-opus-5.5",
            ),
            ("openai/sol", "openai/gpt-6.1-sol"),
            ("zai-coding-plan/glm", "zai-coding-plan/glm-5.3"),
            ("zai-coding-plan/glm-flash", "zai-coding-plan/glm-5.3-flash"),
        ] {
            let entry = find(&models, alias);
            assert_eq!(entry.resolves_to.as_deref(), Some(target), "{alias}");
            assert_eq!(entry.family.as_deref(), Some(alias));
            assert_eq!(entry.label, None);
            assert_eq!(find(&models, target).family.as_deref(), Some(alias));
        }
        assert_eq!(
            find(&models, "anthropic/opus").version.as_deref(),
            Some("5.5")
        );
        assert_eq!(
            find(&models, "github-copilot/claude-opus-4.8")
                .version
                .as_deref(),
            Some("4.8")
        );
        // Families lead, each alias directly before its members, newest first.
        let ids: Vec<_> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(
            &ids[..4],
            [
                "anthropic/opus",
                "anthropic/claude-opus-5-5",
                "anthropic/claude-opus-5",
                "anthropic/claude-opus-4-5",
            ]
        );
        assert_eq!(
            &ids[ids.len() - 2..],
            ["openrouter/~anthropic/claude-opus-latest", "openai/gpt-5.5"]
        );
        for standalone in ["openrouter/~anthropic/claude-opus-latest", "openai/gpt-5.5"] {
            let entry = find(&models, standalone);
            assert_eq!(
                (entry.family.as_ref(), entry.resolves_to.as_ref()),
                (None, None)
            );
        }
    }

    #[test]
    fn the_alias_copies_the_target_capabilities() {
        let mut old = model("anthropic/claude-opus-4-5", None);
        old.entry.efforts = vec!["high".into()];
        let mut new = model("anthropic/claude-opus-5", None);
        new.entry.context_length = Some(1_000_000);
        new.entry.output_limit = Some(128_000);
        new.entry.efforts = vec!["low".into(), "max".into()];
        let models = advertised_from(vec![old, new]);
        let alias = find(&models, "anthropic/opus");
        assert_eq!(alias.context_length, Some(1_000_000));
        assert_eq!(alias.output_limit, Some(128_000));
        assert_eq!(alias.efforts, vec!["low", "max"]);
    }

    #[test]
    fn equal_versions_break_ties_by_release_date_then_id() {
        let models = advertised_from(vec![
            model("anthropic/claude-opus-4-5", Some("2025-11-24")),
            model("anthropic/claude-opus-4-5-20251101", Some("2025-11-24")),
            model("p/claude-opus-5", Some("2026-03-01")),
            model("p/claude-opus-5-20260101", Some("2026-01-01")),
            model("q/claude-sonnet-5-20250101", None),
            model("q/claude-sonnet-5", Some("2025-01-01")),
        ]);
        assert_eq!(
            find(&models, "anthropic/opus").resolves_to.as_deref(),
            Some("anthropic/claude-opus-4-5-20251101")
        );
        assert_eq!(
            find(&models, "p/opus").resolves_to.as_deref(),
            Some("p/claude-opus-5")
        );
        // A missing release date sorts oldest.
        assert_eq!(
            find(&models, "q/sonnet").resolves_to.as_deref(),
            Some("q/claude-sonnet-5")
        );
    }

    #[test]
    fn an_alias_that_names_a_real_model_is_not_built() {
        let models = advertised_from(vec![
            model("acme/opus", None),
            model("acme/claude-opus-5", None),
        ]);
        let ids: Vec<_> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["acme/opus", "acme/claude-opus-5"]);
        assert!(models
            .iter()
            .all(|m| m.family.is_none() && m.resolves_to.is_none()));
    }

    #[test]
    fn two_patterns_claiming_one_alias_leave_both_standalone() {
        let models = advertised_from(vec![
            model("zen/claude-sol-1", None),
            model("zen/gpt-6-sol", None),
            model("zen/claude-opus-5", None),
        ]);
        assert!(models.iter().all(|m| m.id != "zen/sol"));
        assert_eq!(find(&models, "zen/gpt-6-sol").family, None);
        assert_eq!(find(&models, "zen/claude-sol-1").family, None);
        assert_eq!(
            find(&models, "zen/opus").resolves_to.as_deref(),
            Some("zen/claude-opus-5")
        );
    }

    #[test]
    fn unscoped_and_duplicate_ids_stay_as_given() {
        let models = advertised_from(vec![
            model("claude-opus-5", None),
            model("/claude-opus-5", None),
            model("a/glm-5", Some("2026-01-01")),
            model("a/glm-5", Some("2027-01-01")),
        ]);
        let ids: Vec<_> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["a/glm", "a/glm-5", "claude-opus-5", "/claude-opus-5"]);
    }

    #[test]
    fn the_output_passes_catalog_cache_validation_and_resolves_at_spawn() {
        let models = advertised_from(vec![
            model("anthropic/claude-opus-5", Some("2026-07-24")),
            model("anthropic/claude-opus-5-5", Some("2026-09-22")),
            model("github-copilot/claude-opus-5", Some("2026-07-24")),
            model("zai-coding-plan/glm-5.3", Some("2026-08-14")),
        ]);
        let adapters = vec![super::super::AdapterInfo {
            id: "opencode".into(),
            name: "OpenCode".into(),
            models,
        }];
        super::super::catalog_cache::validate(&adapters).unwrap();
        let catalog = super::super::AdapterCatalog::new(adapters);
        assert_eq!(
            catalog.resolve_model("opencode", "anthropic/opus").unwrap(),
            "anthropic/claude-opus-5-5"
        );
        assert_eq!(
            catalog
                .resolve_model("opencode", "github-copilot/opus")
                .unwrap(),
            "github-copilot/claude-opus-5"
        );
        assert_eq!(
            catalog
                .resolve_model("opencode", "anthropic/claude-opus-5")
                .unwrap(),
            "anthropic/claude-opus-5"
        );
        let missing = catalog
            .resolve_model("opencode", "anthropic/claude-opus-9")
            .unwrap_err()
            .to_string();
        assert!(missing.contains("anthropic/claude-opus-9"), "{missing}");
        assert!(catalog.resolve_model("opencode", "openai/opus").is_err());
    }
}
