use std::collections::HashSet;
use std::path::Path;

use serde::{Deserialize, Deserializer, Serialize};

use super::{AdapterError, Result};

pub const MAX_COMMAND_PREFIXES: usize = 64;
pub const MAX_COMMAND_TOKENS: usize = 16;
pub const MAX_COMMAND_TOKEN_BYTES: usize = 64;

/// One canonical argv prefix. Tokens are deliberately kept private: callers
/// can inspect them but cannot mutate a validated policy after construction.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub struct CommandTokenPrefix(Vec<String>);

impl CommandTokenPrefix {
    pub fn new(tokens: Vec<String>) -> std::result::Result<Self, String> {
        if !(1..=MAX_COMMAND_TOKENS).contains(&tokens.len()) {
            return Err(format!(
                "command prefix must contain 1-{MAX_COMMAND_TOKENS} tokens"
            ));
        }
        for token in &tokens {
            if !(1..=MAX_COMMAND_TOKEN_BYTES).contains(&token.len()) {
                return Err(format!(
                    "command token must contain 1-{MAX_COMMAND_TOKEN_BYTES} ASCII characters"
                ));
            }
            if !token.is_ascii()
                || !token.bytes().all(|b| {
                    b.is_ascii_alphanumeric()
                        || matches!(
                            b,
                            b'_' | b'.' | b'/' | b':' | b'@' | b'%' | b'+' | b'=' | b',' | b'-'
                        )
                })
            {
                return Err(format!("invalid command token {token:?}"));
            }
        }
        Ok(Self(tokens))
    }

    pub fn tokens(&self) -> &[String] {
        &self.0
    }

    /// Stable representation shared by provider compilers and fixtures.
    /// The token grammar excludes whitespace, so joining with one ASCII space
    /// is unambiguous and round-trippable.
    pub fn canonical_command(&self) -> String {
        self.0.join(" ")
    }
}

impl<'de> Deserialize<'de> for CommandTokenPrefix {
    fn deserialize<D>(deserializer: D) -> std::result::Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let tokens = Vec::<String>::deserialize(deserializer)?;
        Self::new(tokens).map_err(serde::de::Error::custom)
    }
}

/// Upper bounds match the `project_command_guardrails` name/reason checks,
/// which count Unicode code points (`char_length`).
pub const MAX_GUARDRAIL_NAME_CHARS: usize = 200;
pub const MAX_GUARDRAIL_REASON_CHARS: usize = 2_048;

/// Collapse every run of whitespace or control characters (CR, LF, tab, other
/// C0/C1, U+2028/2029) to one space and trim the ends, so a denial built from
/// stored text is exactly one line in every provider.
pub fn flatten_display_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut pending_space = false;
    for ch in text.chars() {
        if ch.is_whitespace() || ch.is_control() {
            pending_space = true;
            continue;
        }
        if pending_space && !out.is_empty() {
            out.push(' ');
        }
        pending_space = false;
        out.push(ch);
    }
    out
}

/// The project guardrail that owns one command prefix. It is shown to the
/// agent in the denial and has no effect on what is denied.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandGuardrailLabel {
    name: String,
    reason: String,
}

impl CommandGuardrailLabel {
    pub fn new(name: String, reason: String) -> std::result::Result<Self, String> {
        for (field, value, max) in [
            ("name", &name, MAX_GUARDRAIL_NAME_CHARS),
            ("reason", &reason, MAX_GUARDRAIL_REASON_CHARS),
        ] {
            if value.chars().count() > max {
                return Err(format!(
                    "command guardrail {field} exceeds {max} characters"
                ));
            }
            if flatten_display_text(value).is_empty() {
                return Err(format!("command guardrail {field} is empty"));
            }
        }
        Ok(Self { name, reason })
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn reason(&self) -> &str {
        &self.reason
    }
}

impl<'de> Deserialize<'de> for CommandGuardrailLabel {
    fn deserialize<D>(deserializer: D) -> std::result::Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct RawLabel {
            name: String,
            reason: String,
        }
        let raw = RawLabel::deserialize(deserializer)?;
        Self::new(raw.name, raw.reason).map_err(serde::de::Error::custom)
    }
}

/// Bounded deny-policy for native command execution. There is intentionally
/// no MCP deny-list here: MCP authorization is a separate control-plane
/// concern. An empty prefix list imposes no native-command restrictions.
///
/// `command_labels` is either empty (unlabelled) or index-aligned with
/// `command_prefixes`. An absent and an empty wire array both decode to
/// unlabelled; a nonempty array of any other length is rejected.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GuardrailPolicy {
    command_prefixes: Vec<CommandTokenPrefix>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    command_labels: Vec<CommandGuardrailLabel>,
}

impl<'de> Deserialize<'de> for GuardrailPolicy {
    fn deserialize<D>(deserializer: D) -> std::result::Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct RawPolicy {
            command_prefixes: Vec<CommandTokenPrefix>,
            #[serde(default)]
            command_labels: Vec<CommandGuardrailLabel>,
        }
        let raw = RawPolicy::deserialize(deserializer)?;
        GuardrailPolicy::with_labels(raw.command_prefixes, raw.command_labels)
            .map_err(serde::de::Error::custom)
    }
}

impl GuardrailPolicy {
    pub fn new(prefixes: Vec<CommandTokenPrefix>) -> std::result::Result<Self, String> {
        Self::with_labels(prefixes, Vec::new())
    }

    pub fn with_labels(
        prefixes: Vec<CommandTokenPrefix>,
        labels: Vec<CommandGuardrailLabel>,
    ) -> std::result::Result<Self, String> {
        if prefixes.len() > MAX_COMMAND_PREFIXES {
            return Err(format!(
                "guardrail policy contains more than {MAX_COMMAND_PREFIXES} command prefixes"
            ));
        }
        let mut seen = HashSet::with_capacity(prefixes.len());
        for prefix in &prefixes {
            if !seen.insert(prefix.clone()) {
                return Err(format!(
                    "duplicate command prefix {:?} is not canonical",
                    prefix.canonical_command()
                ));
            }
        }
        if !labels.is_empty() && labels.len() != prefixes.len() {
            return Err(format!(
                "guardrail policy has {} command labels for {} command prefixes",
                labels.len(),
                prefixes.len()
            ));
        }
        Ok(Self {
            command_prefixes: prefixes,
            command_labels: labels,
        })
    }

    pub fn command_prefixes(&self) -> &[CommandTokenPrefix] {
        &self.command_prefixes
    }

    pub fn command_labels(&self) -> &[CommandGuardrailLabel] {
        &self.command_labels
    }

    pub fn is_empty(&self) -> bool {
        self.command_prefixes.is_empty()
    }

    pub fn validate(&self) -> std::result::Result<(), String> {
        Self::with_labels(self.command_prefixes.clone(), self.command_labels.clone()).map(|_| ())
    }

    /// One-line denial text for the prefix at `index`, shared by every
    /// provider: ``command guardrail "<name>" blocks `<prefix>`: <reason>``.
    pub fn denial_message(&self, index: usize) -> String {
        let command = self
            .command_prefixes
            .get(index)
            .map(CommandTokenPrefix::canonical_command)
            .unwrap_or_default();
        match self.command_labels.get(index) {
            Some(label) => format!(
                "command guardrail \"{}\" blocks `{command}`: {}",
                flatten_display_text(&label.name),
                flatten_display_text(&label.reason)
            ),
            None => format!("command guardrail blocks `{command}`"),
        }
    }

    /// `(canonical command, denial message)` per prefix, in policy order.
    pub fn denial_rules(&self) -> Vec<(String, String)> {
        self.command_prefixes
            .iter()
            .enumerate()
            .map(|(index, prefix)| (prefix.canonical_command(), self.denial_message(index)))
            .collect()
    }
}

/// Atomically replace an adapter-owned policy file. Provider implementations
/// must write only files they own, and must never merge an untrusted existing
/// file in place. The temporary file is created beside the destination so the
/// final rename is atomic on the target filesystem.
pub async fn write_owned_atomic(path: &Path, contents: &[u8]) -> Result<()> {
    let parent = path.parent().ok_or_else(|| {
        AdapterError::Other(format!("policy path has no parent: {}", path.display()))
    })?;
    tokio::fs::create_dir_all(parent)
        .await
        .map_err(AdapterError::from_io)?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| {
            AdapterError::Other(format!("invalid policy filename: {}", path.display()))
        })?;
    let tmp = parent.join(format!(".{file_name}.unc-{}.tmp", uuid::Uuid::new_v4()));
    let result = async {
        tokio::fs::write(&tmp, contents)
            .await
            .map_err(AdapterError::from_io)?;
        tokio::fs::rename(&tmp, path)
            .await
            .map_err(AdapterError::from_io)?;
        Ok(())
    }
    .await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(tmp).await;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn portable_token_grammar_and_bounds() {
        let valid =
            CommandTokenPrefix::new(vec!["git".into(), "status".into(), "--short".into()]).unwrap();
        assert_eq!(valid.canonical_command(), "git status --short");
        for bad in [
            "",
            "has space",
            "$(shell)",
            "café",
            "semi;colon",
            "pipe|next",
            "amp&next",
            "quoted'word",
            "quoted\"word",
            "back\\slash",
            "redirect>file",
            "glob*",
        ] {
            assert!(
                CommandTokenPrefix::new(vec![bad.into()]).is_err(),
                "{bad:?}"
            );
        }
        assert!(CommandTokenPrefix::new(vec!["a".repeat(65)]).is_err());
        assert!(CommandTokenPrefix::new(vec!["x".into(); 17]).is_err());
    }

    #[test]
    fn duplicate_prefix_is_noncanonical() {
        let prefix = CommandTokenPrefix::new(vec!["cargo".into(), "test".into()]).unwrap();
        assert!(GuardrailPolicy::new(vec![prefix.clone(), prefix]).is_err());
    }

    #[test]
    fn serde_rejects_unknown_or_malformed_policy() {
        assert!(serde_json::from_str::<GuardrailPolicy>(
            r#"{"commandPrefixes":[["git","status"]]}"#
        )
        .is_ok());
        assert!(
            serde_json::from_str::<GuardrailPolicy>(r#"{"commandPrefixes":[["git status"]]}"#)
                .is_err()
        );
        assert!(serde_json::from_str::<GuardrailPolicy>(r#"{"mcpDeny":["x"]}"#).is_err());
    }

    fn label(name: &str, reason: &str) -> CommandGuardrailLabel {
        CommandGuardrailLabel::new(name.into(), reason.into()).unwrap()
    }

    fn sleep_prefix() -> CommandTokenPrefix {
        CommandTokenPrefix::new(vec!["sleep".into()]).unwrap()
    }

    #[test]
    fn labels_are_index_aligned_and_empty_means_unlabelled() {
        let labelled = serde_json::from_str::<GuardrailPolicy>(
            r#"{"commandPrefixes":[["sleep"]],"commandLabels":[{"name":"no sleep","reason":"it hangs your turn"}]}"#,
        )
        .unwrap();
        assert_eq!(
            labelled.denial_message(0),
            "command guardrail \"no sleep\" blocks `sleep`: it hangs your turn"
        );
        for unlabelled in [
            r#"{"commandPrefixes":[["sleep"]]}"#,
            r#"{"commandPrefixes":[["sleep"]],"commandLabels":[]}"#,
        ] {
            let policy = serde_json::from_str::<GuardrailPolicy>(unlabelled).unwrap();
            assert!(policy.command_labels().is_empty());
            assert_eq!(policy.denial_message(0), "command guardrail blocks `sleep`");
        }
        let serialized =
            serde_json::to_value(GuardrailPolicy::new(vec![sleep_prefix()]).unwrap()).unwrap();
        assert!(serialized.get("commandLabels").is_none());
        assert!(serde_json::from_str::<GuardrailPolicy>(
            r#"{"commandPrefixes":[["sleep"],["rm"]],"commandLabels":[{"name":"a","reason":"b"}]}"#
        )
        .is_err());
        assert!(serde_json::from_str::<GuardrailPolicy>(
            r#"{"commandPrefixes":[["sleep"]],"commandLabels":[{"name":"a","reason":"b","extra":1}]}"#
        )
        .is_err());
    }

    #[test]
    fn label_bounds_apply_to_raw_and_flattened_text() {
        assert!(CommandGuardrailLabel::new("\n\t".into(), "reason".into()).is_err());
        assert!(CommandGuardrailLabel::new("name".into(), " \r\n ".into()).is_err());
        assert!(CommandGuardrailLabel::new("é".repeat(200), "r".into()).is_ok());
        assert!(CommandGuardrailLabel::new("é".repeat(201), "r".into()).is_err());
        assert!(CommandGuardrailLabel::new("n".into(), "r".repeat(2_048)).is_ok());
        assert!(CommandGuardrailLabel::new("n".into(), "r".repeat(2_049)).is_err());
        assert!(serde_json::from_str::<GuardrailPolicy>(
            r#"{"commandPrefixes":[["sleep"]],"commandLabels":[{"name":"\n\t","reason":"b"}]}"#
        )
        .is_err());
    }

    #[test]
    fn multiline_labels_render_as_one_line() {
        let policy = GuardrailPolicy::with_labels(
            vec![sleep_prefix()],
            vec![label(
                "no\r\nsleep",
                "Avoid fixed waits.\n\tPoll readiness instead.\u{2028}Really.",
            )],
        )
        .unwrap();
        assert_eq!(
            policy.denial_message(0),
            "command guardrail \"no sleep\" blocks `sleep`: Avoid fixed waits. Poll readiness instead. Really."
        );
        assert_eq!(flatten_display_text("  a \u{85}\u{7f} b  "), "a b");
    }
}
