//! Codex model/list parsing and family catalogs.

use std::collections::{BTreeMap, HashSet};

use super::catalog::MAX_MODELS_PER_ADAPTER;
use crate::types::{ModelEntry, ModelTier};

pub fn family_version(id: &str) -> Option<(&str, &str)> {
    let (version, family) = id.strip_prefix("gpt-")?.split_once('-')?;
    if family.is_empty()
        || !family.bytes().all(|c| c.is_ascii_alphabetic())
        || !version
            .split('.')
            .all(|n| !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit()))
    {
        return None;
    }
    Some((family, version))
}

fn numeric_version(version: &str) -> Vec<u64> {
    version
        .split('.')
        .map(|v| v.parse().unwrap_or(u64::MAX))
        .collect()
}

/// Tier of a Codex family; families not listed are not classified.
pub fn tier_of(family: &str) -> Option<ModelTier> {
    match family {
        "astra" => Some(ModelTier::Frontier),
        "sol" => Some(ModelTier::Deep),
        "terra" => Some(ModelTier::Fast),
        _ => None,
    }
}

pub fn label(family: &str) -> String {
    let mut text = family.to_string();
    if let Some(first) = text.get_mut(..1) {
        first.make_ascii_uppercase();
    }
    text
}

/// Family alias followed by its concrete models, newest first. Standalone ids
/// retain their provider order after the families.
pub fn advertised_from(models: Vec<ModelEntry>) -> Vec<ModelEntry> {
    let mut families: BTreeMap<String, Vec<ModelEntry>> = BTreeMap::new();
    let mut standalone = Vec::new();
    let mut seen = HashSet::new();
    for mut model in models {
        if !seen.insert(model.id.clone()) {
            continue;
        }
        if let Some((family, version)) = family_version(&model.id) {
            model.family = Some(family.to_string());
            model.version = Some(version.to_string());
            model.label = Some(format!("{} {version}", label(family)));
            model.tier = tier_of(family);
            families.entry(family.to_string()).or_default().push(model);
        } else {
            standalone.push(model);
        }
    }
    let mut out = Vec::new();
    for (family, mut versions) in families {
        versions.sort_by(|a, b| {
            numeric_version(b.version.as_deref().unwrap())
                .cmp(&numeric_version(a.version.as_deref().unwrap()))
                .then_with(|| b.id.cmp(&a.id))
        });
        let mut alias = versions[0].clone();
        alias.resolves_to = Some(alias.id.clone());
        alias.id = family.clone();
        alias.label = Some(label(&family));
        out.push(alias);
        out.extend(versions);
    }
    out.extend(standalone);
    out
}

pub fn parse_page(result: &serde_json::Value) -> Option<(Vec<ModelEntry>, Option<String>)> {
    let array = result
        .as_array()
        .or_else(|| result.get("models")?.as_array())
        .or_else(|| result.get("data")?.as_array())?;
    let models = array
        .iter()
        .filter_map(|m| {
            let id = m.get("id")?.as_str()?;
            if id.is_empty() || id.len() > 256 {
                return None;
            }
            let limit = |key| {
                m.get(key)
                    .and_then(|v| v.as_u64())
                    .and_then(|n| u32::try_from(n).ok())
                    .filter(|n| *n > 0)
            };
            Some(ModelEntry {
                tier: None,
                id: id.into(),
                family: None,
                version: None,
                label: None,
                resolves_to: None,
                context_length: limit("contextWindow"),
                output_limit: limit("maxOutputTokens"),
                efforts: m
                    .get("supportedReasoningEfforts")
                    .and_then(|v| v.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| {
                                x.as_str()
                                    .or_else(|| x.get("reasoningEffort")?.as_str())
                                    .map(str::to_string)
                            })
                            .collect()
                    })
                    .unwrap_or_default(),
            })
        })
        .collect();
    Some((
        models,
        result
            .get("nextCursor")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string),
    ))
}

/// Bounded pagination. The caller owns the overall probe deadline.
pub async fn discover_pages<C: Send>(
    state: &mut C,
    mut fetch: impl for<'a> FnMut(
            &'a mut C,
            Option<String>,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Option<serde_json::Value>> + Send + 'a>,
        > + Send,
) -> Option<Vec<ModelEntry>> {
    let mut cursor = None;
    let mut cursors = HashSet::new();
    let mut ids = HashSet::new();
    let mut models = Vec::new();
    for _ in 0..20 {
        let (page, next) = parse_page(&fetch(state, cursor).await?)?;
        for model in page {
            if ids.insert(model.id.clone()) {
                models.push(model);
            }
            if models.len() >= MAX_MODELS_PER_ADAPTER {
                break;
            }
        }
        if models.len() >= MAX_MODELS_PER_ADAPTER {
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
        Some(advertised_from(models))
    }
}

fn model_entry(id: &str, efforts: &[&str]) -> ModelEntry {
    ModelEntry {
        tier: None,
        family: None,
        version: None,
        label: None,
        resolves_to: None,
        id: id.to_string(),
        context_length: None,
        output_limit: None,
        efforts: efforts.iter().map(|s| s.to_string()).collect(),
    }
}

/// Snapshot of codex-cli 0.157.0's `model/list`, taken 2026-09-29. Used only
/// when every live discovery attempt (`discover_codex_models`) fails, so it
/// must name the models stored agent configs actually use: an id missing
/// here makes the control plane refuse every spawn of that agent until the
/// runtime restarts. Context/output limits stay `None` because `model/list`
/// does not report them. Refresh this from a live `model/list` whenever codex
/// ships new models.
pub fn fallback_catalog() -> Vec<ModelEntry> {
    const TO_ULTRA: &[&str] = &["low", "medium", "high", "xhigh", "max", "ultra"];
    const TO_MAX: &[&str] = &["low", "medium", "high", "xhigh", "max"];
    advertised_from(vec![
        model_entry("gpt-6-astra", TO_ULTRA),
        model_entry("gpt-6-sol", TO_ULTRA),
        model_entry("gpt-6-luna", TO_MAX),
        model_entry("gpt-5.6-sol", TO_ULTRA),
        model_entry("gpt-5.6-terra", TO_ULTRA),
        model_entry("gpt-5.6-luna", TO_MAX),
        model_entry("gpt-5.5", &["low", "medium", "high", "xhigh"]),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn families_sort_numeric_versions_and_keep_standalone_ids() {
        let (models, _) = parse_page(&json!({"data":[{"id":"gpt-5.6-sol"},{"id":"gpt-6-sol"},{"id":"gpt-5.10-sol"},{"id":"gpt-5.5"}]})).unwrap();
        let models = advertised_from(models);
        assert_eq!(
            models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            ["sol", "gpt-6-sol", "gpt-5.10-sol", "gpt-5.6-sol", "gpt-5.5"]
        );
        assert_eq!(models[0].resolves_to.as_deref(), Some("gpt-6-sol"));
        assert_eq!(models[0].label.as_deref(), Some("Sol"));
        assert_eq!(models[1].label.as_deref(), Some("Sol 6"));
        assert_eq!(models[4].family, None);
        for id in ["gpt-5.5", "gpt-a-sol", "gpt-6-", "gpt-6-sol-preview"] {
            assert_eq!(family_version(id), None);
        }
    }

    #[test]
    fn families_carry_their_tier_and_standalone_ids_stay_untiered() {
        let catalog = fallback_catalog();
        let tier = |id: &str| catalog.iter().find(|e| e.id == id).unwrap().tier;
        for (id, expected) in [
            ("astra", Some(ModelTier::Frontier)),
            ("gpt-6-astra", Some(ModelTier::Frontier)),
            ("sol", Some(ModelTier::Deep)),
            ("gpt-5.6-sol", Some(ModelTier::Deep)),
            ("terra", Some(ModelTier::Fast)),
            ("gpt-5.6-terra", Some(ModelTier::Fast)),
            ("luna", None),
            ("gpt-6-luna", None),
            ("gpt-5.5", None),
        ] {
            assert_eq!(tier(id), expected, "{id}");
        }
    }

    #[tokio::test]
    async fn pagination_deduplicates_pages_and_stops_repeated_cursor() {
        let mut calls = 0;
        let models = discover_pages(&mut calls, |calls, cursor| {
            Box::pin(async move {
                *calls += 1;
                let result = if cursor.is_none() {
                    json!({"data":[{"id":"gpt-5.6-sol"}],"nextCursor":"page2"})
                } else {
                    json!({"data":[{"id":"gpt-5.6-sol"},{"id":"gpt-6-sol"}],"nextCursor":"page2"})
                };
                Some(result)
            })
        })
        .await
        .unwrap();
        assert_eq!(calls, 2);
        assert_eq!(models.len(), 3);
        assert_eq!(models[0].resolves_to.as_deref(), Some("gpt-6-sol"));
    }

    #[tokio::test]
    async fn pagination_limits_pages_and_rejects_partial_failure() {
        let mut calls = 0;
        discover_pages(&mut calls, |calls, _| {
            Box::pin(async move {
                *calls += 1;
                Some(json!({"data":[{"id":"gpt-6-sol"}],"nextCursor":calls.to_string()}))
            })
        })
        .await
        .unwrap();
        assert_eq!(calls, 20);
        let mut calls = 0;
        assert!(discover_pages(&mut calls, |calls, _| Box::pin(async move {
            *calls += 1;
            if *calls == 1 {
                Some(json!({"data":[{"id":"gpt-6-sol"}],"nextCursor":"next"}))
            } else {
                None
            }
        }))
        .await
        .is_none());
    }
}
