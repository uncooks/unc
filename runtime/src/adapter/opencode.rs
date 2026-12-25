//! OpenCode adapter — HTTP-mode (spec/core/opencode-adapter.md).
//!
//! `opencode serve` runs headless on a kernel-assigned port; the runtime
//! drives it over HTTP/SSE via `HttpProtocol`. This module just supplies the
//! configuration files, command, and env-vars; the protocol implementation
//! lives in `opencode_protocol.rs`.

use std::path::Path;
use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Value};

use super::mock::SimpleScreenParser;
use super::{
    Adapter, AdapterCapabilities, HttpProtocol, InterruptMethod, PromptPattern, ScreenParser,
    SpawnMode, StopMethod,
};
use crate::adapter::opencode_protocol::OpenCodeHttpProtocol;
use crate::types::{
    write_owned_atomic, AdapterError, GuardrailPolicy, McpConfig, Result, SpawnConfig,
};

/// Per-agent opencode config file written into `scratch_dir`. opencode finds it
/// via `OPENCODE_CONFIG_DIR` (set in `build_env`).
const CONFIG_FILENAME: &str = "opencode.json";

/// Provider-native rules passed to `POST /session` and compared on resume.
/// This is separate from `opencode.json`: the latter uses OpenCode's config
/// shorthand, while the session API accepts the compiled array form.
const GUARDRAIL_FILENAME: &str = "opencode-command-policy.json";

/// Runtime-owned opencode plugin, relative to `scratch_dir`. opencode loads
/// `<OPENCODE_CONFIG_DIR>/plugin/*.js` and runs its `tool.execute.before`
/// hook ahead of the bash tool's permission check, so the denial names the
/// guardrail and its reason. Written only for a nonempty policy; the engine
/// deletes it before every spawn.
pub(crate) const GUARDRAIL_PLUGIN_PATH: &str = "plugin/unc-command-guardrails.js";

/// OpenCode switch that skips skill discovery outside its config directories.
const DISABLE_EXTERNAL_SKILLS_ENV: &str = "OPENCODE_DISABLE_EXTERNAL_SKILLS";

/// Fixed opencode-agent name the runtime owns. Written into the inline
/// agent block of `opencode.json` and passed to `POST /session` so opencode
/// resolves the per-session system prompt and permission ruleset from the
/// same definition. See spec §4.
pub(crate) const PRIMARY_AGENT_NAME: &str = "primary";

#[derive(Debug, Default, Clone)]
pub struct OpenCodeAdapter;

#[async_trait]
impl Adapter for OpenCodeAdapter {
    fn name(&self) -> &str {
        "opencode"
    }

    fn requires_unc_prewarm(&self) -> bool {
        true
    }

    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities {
            supports_context_length: true,
            supports_messages: true,
            supports_guardrails: true,
        }
    }

    fn spawn_mode(&self) -> SpawnMode {
        SpawnMode::Http {
            listen_url_pattern: r"opencode server listening on (http://[\d.]+:\d+)",
            health_path: "/global/health",
        }
    }

    async fn configure_mcp(&self, scratch_dir: &Path, config: &McpConfig) -> Result<()> {
        // Header values stay off disk (`McpHeaderEnv`): opencode replaces
        // `{env:VAR}` with the variable's value in the config text before
        // parsing it, see `mcp_header_env_value`.
        let config = &super::mcp_config_with_header_refs(config, |env| format!("{{env:{env}}}"));
        update_opencode_json(scratch_dir, |root| {
            let mcp = root
                .as_object_mut()
                .expect("root object")
                .entry("mcp")
                .or_insert_with(|| json!({}));
            let mcp_obj = mcp
                .as_object_mut()
                .ok_or_else(|| AdapterError::Other("mcp must be an object".into()))?;
            for (name, entry) in &config.servers {
                let mut server = json!({
                    "type": "remote",
                    "url": entry.url,
                    "enabled": true,
                    "timeout": 900000,
                });
                // The per-agent MCP proxy requires its own bearer, and a
                // spawn that never got a proxy carries the control plane's.
                // Drop them and every MCP call fails. opencode's remote-server
                // config takes them as given (`ConfigMCPV1.Remote.headers`);
                // here each is an `{env:...}` reference.
                if !entry.headers.is_empty() {
                    server["headers"] = json!(entry.headers);
                }
                mcp_obj.insert(name.clone(), server);
            }
            Ok(())
        })
        .await
    }

    async fn configure_guardrails(
        &self,
        scratch_dir: &Path,
        _working_dir: &Path,
        policy: &GuardrailPolicy,
    ) -> Result<()> {
        let rules = compile_command_policy(policy);
        let bytes = serde_json::to_vec_pretty(&rules)
            .map_err(|e| AdapterError::Other(format!("encode opencode guardrails: {e}")))?;
        write_owned_atomic(&scratch_dir.join(GUARDRAIL_FILENAME), &bytes).await?;
        if !policy.is_empty() {
            let plugin = super::command_guardrail_js::render_opencode_plugin(policy)?;
            write_owned_atomic(&scratch_dir.join(GUARDRAIL_PLUGIN_PATH), plugin.as_bytes()).await?;
        }

        // Agent definitions use PermissionConfig shorthand, not the compiled
        // PermissionRuleset accepted by the session API.  Keep the same order:
        // neutralizing universal allow, then exact/argv-tail denies.
        update_opencode_json(scratch_dir, |root| {
            let primary = primary_agent_object(root)?;
            let mut bash = serde_json::Map::new();
            for prefix in policy.command_prefixes() {
                let command = prefix.canonical_command();
                bash.insert(command.clone(), json!("deny"));
                bash.insert(format!("{command} *"), json!("deny"));
            }
            let mut permission = serde_json::Map::new();
            permission.insert("*".to_string(), json!("allow"));
            if !bash.is_empty() {
                permission.insert("bash".to_string(), Value::Object(bash));
            }
            primary.insert("permission".to_string(), Value::Object(permission));
            Ok(())
        })
        .await
    }

    async fn configure_system_context(&self, scratch_dir: &Path, prompt: &str) -> Result<()> {
        update_opencode_json(scratch_dir, |root| {
            // Merge instead of replacing the primary block: configure_guardrails
            // runs first, and a resume must retain both its native permission
            // config and the control plane's persisted initialPrompt snapshot.
            primary_agent_object(root)?.insert("prompt".to_string(), json!(prompt));
            Ok(())
        })
        .await
    }

    async fn configure_harness_settings(
        &self,
        scratch_dir: &Path,
        config: &SpawnConfig,
    ) -> Result<()> {
        update_opencode_json(scratch_dir, |root| {
            let object = root.as_object_mut().expect("root object");
            for (key, value) in &config.harness_settings.native {
                object.insert(key.clone(), value.clone());
            }
            object.insert("share".to_string(), json!("disabled"));
            object.insert(
                "snapshot".to_string(),
                json!(config.harness_settings.option("snapshots", false)),
            );
            object.insert(
                "autoupdate".to_string(),
                json!(config.harness_settings.option("autoUpdate", false)),
            );
            Ok(())
        })
        .await
    }

    fn build_command(
        &self,
        config: &SpawnConfig,
        _scratch_dir: &Path,
        _session_id: Option<&str>,
    ) -> (String, Vec<String>) {
        let mut args = vec![
            "serve".to_string(),
            "--port".to_string(),
            "0".to_string(),
            "--hostname".to_string(),
            "127.0.0.1".to_string(),
        ];
        args.extend(config.extra_args.clone());
        args.extend(config.harness_settings.args.clone());
        ("opencode".to_string(), args)
    }

    fn build_env(&self, config: &SpawnConfig, scratch_dir: &Path) -> Vec<(String, String)> {
        let mut env = vec![
            (
                "OPENCODE_DISABLE_PROJECT_CONFIG".to_string(),
                "1".to_string(),
            ),
            (
                "OPENCODE_CONFIG_DIR".to_string(),
                scratch_dir.display().to_string(),
            ),
        ];
        // OpenCode lists every skill under `~/.claude/skills` and
        // `~/.agents/skills`, which on a shared host includes the skills
        // Claude syncs from the claude.ai account. The switch also hides the
        // repository's own `.claude/skills` and `.agents/skills`. An explicit
        // project environment value wins.
        if !config.harness_settings.option("externalSkills", false)
            && !config
                .harness_settings
                .env
                .contains_key(DISABLE_EXTERNAL_SKILLS_ENV)
        {
            env.push((DISABLE_EXTERNAL_SKILLS_ENV.to_string(), "1".to_string()));
        }
        env.extend(crate::agent_env::provider_homes().opencode_env());
        env
    }

    /// opencode substitutes `{env:VAR}` into the raw JSON text, inside the
    /// string literal `configure_mcp` wrote. The value must therefore be the
    /// JSON-escaped body of a string, or a `"` or `\` in a header breaks or
    /// changes the config.
    fn mcp_header_env_value(&self, value: &str) -> String {
        let quoted = Value::String(value.to_string()).to_string();
        quoted[1..quoted.len() - 1].to_string()
    }

    fn http_protocol(&self) -> Option<Arc<dyn HttpProtocol>> {
        Some(Arc::new(OpenCodeHttpProtocol))
    }

    // ----- PTY-shaped trait methods: stubs (unreachable in Http mode) -----

    fn prompt_patterns(&self) -> Vec<PromptPattern> {
        vec![]
    }

    fn format_input(&self, text: &str) -> String {
        text.to_string()
    }

    fn interrupt_method(&self) -> InterruptMethod {
        InterruptMethod::PtyInterrupt
    }

    fn stop_method(&self) -> StopMethod {
        StopMethod::Signal(nix::sys::signal::Signal::SIGTERM)
    }

    fn screen_parser(&self) -> Box<dyn ScreenParser> {
        Box::new(SimpleScreenParser {
            prompt: String::new(),
            response_marker: String::new(),
        })
    }
}

fn primary_agent_object(
    root: &mut Value,
) -> std::result::Result<&mut serde_json::Map<String, Value>, AdapterError> {
    let agent = root
        .as_object_mut()
        .expect("root object")
        .entry("agent")
        .or_insert_with(|| json!({}));
    let agents = agent
        .as_object_mut()
        .ok_or_else(|| AdapterError::Other("agent must be an object".into()))?;
    let primary = agents
        .entry(PRIMARY_AGENT_NAME.to_string())
        .or_insert_with(|| json!({}));
    primary
        .as_object_mut()
        .ok_or_else(|| AdapterError::Other("primary agent must be an object".into()))
}

/// Compile the portable denied argv prefixes into OpenCode's ordered native
/// PermissionRuleset. OpenCode uses last-match-wins semantics, so the leading
/// universal allow is essential both for fresh sessions and as a neutralizer
/// when a resume appends a changed policy.
pub(crate) fn compile_command_policy(policy: &GuardrailPolicy) -> Value {
    let mut rules = vec![json!({
        "permission": "*",
        "pattern": "*",
        "action": "allow",
    })];
    for prefix in policy.command_prefixes() {
        let command = prefix.canonical_command();
        rules.push(json!({
            "permission": "bash",
            "pattern": command,
            "action": "deny",
        }));
        rules.push(json!({
            "permission": "bash",
            "pattern": format!("{command} *"),
            "action": "deny",
        }));
    }
    Value::Array(rules)
}

pub(crate) async fn load_command_policy(scratch_dir: &Path) -> Result<Value> {
    let path = scratch_dir.join(GUARDRAIL_FILENAME);
    let bytes = tokio::fs::read(&path)
        .await
        .map_err(AdapterError::from_io)?;
    let rules: Value = serde_json::from_slice(&bytes)
        .map_err(|e| AdapterError::Other(format!("parse {}: {e}", path.display())))?;
    if !rules.is_array() {
        return Err(AdapterError::Other(format!(
            "{} must contain a permission rule array",
            path.display()
        ))
        .into());
    }
    Ok(rules)
}

/// Load `<scratch_dir>/opencode.json` (or initialise an empty object), pass
/// the parsed root to `f` for mutation, then write the result back.
/// Both `configure_mcp` and `configure_system_context` funnel through this
/// helper so they don't clobber each other's writes.
async fn update_opencode_json<F>(scratch_dir: &Path, f: F) -> Result<()>
where
    F: FnOnce(&mut Value) -> std::result::Result<(), AdapterError>,
{
    let path = scratch_dir.join(CONFIG_FILENAME);
    let mut root: Value = match tokio::fs::read_to_string(&path).await {
        Ok(s) if !s.trim().is_empty() => serde_json::from_str(&s)
            .map_err(|e| AdapterError::Other(format!("parse opencode.json: {e}")))?,
        _ => json!({}),
    };
    if !root.is_object() {
        return Err(AdapterError::Other("opencode.json root must be an object".into()).into());
    }
    f(&mut root)?;
    // The agent block must exist even when this spawn carried no system
    // prompt: every `prompt_async` names `PRIMARY_AGENT_NAME`, and opencode
    // FAILS a turn whose agent it can't resolve ("Agent not found") rather
    // than falling back to its default. An empty block is enough — opencode
    // fills in its own defaults and, with no `prompt` key, keeps its built-in
    // system prompt, which is exactly the promptless case.
    let agent = root
        .as_object_mut()
        .expect("root object")
        .entry("agent")
        .or_insert_with(|| json!({}));
    if let Some(agents) = agent.as_object_mut() {
        agents
            .entry(PRIMARY_AGENT_NAME.to_string())
            .or_insert_with(|| json!({}));
    }
    let data =
        serde_json::to_string_pretty(&root).map_err(|e| AdapterError::Other(e.to_string()))?;
    write_owned_atomic(&path, data.as_bytes()).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{CommandTokenPrefix, McpServerEntry};
    use std::collections::HashMap;
    use tempfile::tempdir;

    #[test]
    fn spawn_mode_is_http() {
        let a = OpenCodeAdapter;
        assert!(matches!(a.spawn_mode(), SpawnMode::Http { .. }));
    }

    #[test]
    fn build_command_is_serve() {
        let a = OpenCodeAdapter;
        let dir = tempdir().unwrap();
        let cfg = SpawnConfig {
            working_dir: dir.path().to_path_buf(),
            ..Default::default()
        };
        let (bin, args) = a.build_command(&cfg, dir.path(), None);
        assert_eq!(bin, "opencode");
        assert_eq!(args[0], "serve");
        assert!(args.iter().any(|a| a == "--port"));
        assert!(args.iter().any(|a| a == "127.0.0.1"));
    }

    #[tokio::test]
    async fn harness_config_keeps_sharing_disabled() {
        let adapter = OpenCodeAdapter;
        let dir = tempdir().unwrap();
        let mut config = SpawnConfig::default();
        config
            .harness_settings
            .native
            .insert("formatter".into(), json!({"prettier": true}));
        config
            .harness_settings
            .options
            .insert("snapshots".into(), true);
        adapter
            .configure_harness_settings(dir.path(), &config)
            .await
            .unwrap();
        let value: Value = serde_json::from_slice(
            &tokio::fs::read(dir.path().join(CONFIG_FILENAME))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(value["share"], json!("disabled"));
        assert_eq!(value["snapshot"], json!(true));
        assert_eq!(value["autoupdate"], json!(false));
        assert_eq!(value["formatter"]["prettier"], json!(true));
    }

    #[test]
    fn build_env_injects_config_dir() {
        let a = OpenCodeAdapter;
        let dir = tempdir().unwrap();
        let env = a.build_env(&SpawnConfig::default(), dir.path());
        let keys: Vec<&str> = env.iter().map(|(k, _)| k.as_str()).collect();
        assert!(keys.contains(&"OPENCODE_DISABLE_PROJECT_CONFIG"));
        assert!(keys.contains(&"OPENCODE_CONFIG_DIR"));
        let cfg_dir = env
            .iter()
            .find(|(k, _)| k == "OPENCODE_CONFIG_DIR")
            .map(|(_, v)| v.clone())
            .unwrap();
        assert_eq!(cfg_dir, dir.path().display().to_string());
    }

    #[test]
    fn build_env_disables_external_skills_unless_enabled_or_set_by_the_project() {
        let dir = tempdir().unwrap();
        let external_skills = |config: &SpawnConfig| {
            OpenCodeAdapter
                .build_env(config, dir.path())
                .into_iter()
                .filter(|(key, _)| key == DISABLE_EXTERNAL_SKILLS_ENV)
                .map(|(_, value)| value)
                .collect::<Vec<_>>()
        };
        let mut config = SpawnConfig::default();
        assert_eq!(external_skills(&config), ["1"]);

        config
            .harness_settings
            .options
            .insert("externalSkills".into(), true);
        assert!(external_skills(&config).is_empty());

        config.harness_settings.options.clear();
        config
            .harness_settings
            .env
            .insert(DISABLE_EXTERNAL_SKILLS_ENV.into(), "0".into());
        assert!(
            external_skills(&config).is_empty(),
            "the project's explicit value is the only one"
        );
    }

    #[tokio::test]
    async fn config_writes_merged_json() {
        let a = OpenCodeAdapter;
        let dir = tempdir().unwrap();

        let mut mcp = McpConfig::default();
        mcp.servers.insert(
            "unc".into(),
            McpServerEntry {
                url: "http://127.0.0.1:42424".into(),
                headers: HashMap::new(),
            },
        );
        a.configure_mcp(dir.path(), &mcp).await.unwrap();
        a.configure_system_context(dir.path(), "hello world")
            .await
            .unwrap();

        let s = tokio::fs::read_to_string(dir.path().join(CONFIG_FILENAME))
            .await
            .unwrap();
        let v: Value = serde_json::from_str(&s).unwrap();
        assert_eq!(v["mcp"]["unc"]["type"], "remote");
        assert_eq!(v["mcp"]["unc"]["url"], "http://127.0.0.1:42424");
        assert_eq!(v["mcp"]["unc"]["enabled"], true);
        assert!(
            v["mcp"]["unc"].get("headers").is_none(),
            "no headers key when the entry carries none"
        );
        assert_eq!(v["agent"]["primary"]["prompt"], "hello world");
    }

    #[tokio::test]
    async fn empty_policy_writes_no_guardrail_plugin() {
        let a = OpenCodeAdapter;
        let dir = tempdir().unwrap();
        a.configure_guardrails(dir.path(), dir.path(), &GuardrailPolicy::default())
            .await
            .unwrap();
        assert!(!dir.path().join(GUARDRAIL_PLUGIN_PATH).exists());
    }

    #[tokio::test]
    async fn guardrail_plugin_throws_the_labelled_denial_for_bash_only() {
        use crate::adapter::command_guardrail_js::tests::{labelled_policy, node_available};
        let a = OpenCodeAdapter;
        let dir = tempdir().unwrap();
        let policy =
            labelled_policy(&[(&["sleep"], "no sleep", "it hangs your turn.\nPoll instead.")]);
        a.configure_guardrails(dir.path(), dir.path(), &policy)
            .await
            .unwrap();
        let plugin = dir.path().join(GUARDRAIL_PLUGIN_PATH);
        assert!(plugin.is_file());
        if !node_available() {
            return;
        }
        // Node treats a `.js` file outside a `"type": "module"` package as
        // CommonJS; opencode (Bun) loads it as ESM. Import an `.mjs` copy.
        let module = dir.path().join("plugin-under-test.mjs");
        std::fs::copy(&plugin, &module).unwrap();
        let script = format!(
            r#"
const plugin = (await import({module})).default;
const hooks = await plugin({{}});
const before = hooks["tool.execute.before"];
const results = [];
for (const [tool, command] of [
  ["bash", "docker run x && for i in $(seq 1 3); do sleep 1; done"],
  ["bash", "echo sleep"],
  ["read", "sleep 1"],
]) {{
  try {{
    await before({{ tool }}, {{ args: {{ command }} }});
    results.push(null);
  }} catch (error) {{
    results.push(error.message);
  }}
}}
process.stdout.write(JSON.stringify(results));
"#,
            module = serde_json::to_string(&format!("file://{}", module.display())).unwrap()
        );
        let output = std::process::Command::new("node")
            .args(["--input-type=module", "-e", &script])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let results: Vec<Option<String>> = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(
            results,
            vec![
                Some(
                    "UNC_COMMAND_POLICY_DENIED: command guardrail \"no sleep\" blocks `sleep`: it hangs your turn. Poll instead. (in subcommand `sleep 1`)"
                        .to_string()
                ),
                None,
                None,
            ]
        );
    }

    #[tokio::test]
    async fn guardrails_and_persisted_prompt_share_primary_agent_config() {
        let a = OpenCodeAdapter;
        let dir = tempdir().unwrap();
        let policy = GuardrailPolicy::new(vec![
            CommandTokenPrefix::new(vec!["touch".into()]).unwrap(),
            CommandTokenPrefix::new(vec!["git".into(), "status".into()]).unwrap(),
        ])
        .unwrap();

        a.configure_guardrails(dir.path(), dir.path(), &policy)
            .await
            .unwrap();
        a.configure_system_context(dir.path(), "persisted snapshot")
            .await
            .unwrap();

        let config: Value = serde_json::from_slice(
            &tokio::fs::read(dir.path().join(CONFIG_FILENAME))
                .await
                .unwrap(),
        )
        .unwrap();
        let primary = &config["agent"][PRIMARY_AGENT_NAME];
        assert_eq!(primary["prompt"], "persisted snapshot");
        assert_eq!(primary["permission"]["*"], "allow");
        assert_eq!(primary["permission"]["bash"]["touch"], "deny");
        assert_eq!(primary["permission"]["bash"]["touch *"], "deny");

        let native = load_command_policy(dir.path()).await.unwrap();
        assert_eq!(
            native,
            json!([
                {"permission":"*", "pattern":"*", "action":"allow"},
                {"permission":"bash", "pattern":"touch", "action":"deny"},
                {"permission":"bash", "pattern":"touch *", "action":"deny"},
                {"permission":"bash", "pattern":"git status", "action":"deny"},
                {"permission":"bash", "pattern":"git status *", "action":"deny"},
            ])
        );
    }

    #[test]
    fn native_rules_are_ordered_exact_then_args_and_reject_shell_syntax() {
        let prefix = CommandTokenPrefix::new(vec!["touch".into()]).unwrap();
        let policy = GuardrailPolicy::new(vec![prefix]).unwrap();
        let rules = compile_command_policy(&policy);
        let rules = rules.as_array().unwrap();
        assert_eq!(rules[0]["permission"], "*");
        assert_eq!(rules[1]["pattern"], "touch");
        assert_eq!(rules[2]["pattern"], "touch *");
        assert_eq!(rules[1]["action"], "deny");
        assert_eq!(rules[2]["action"], "deny");
        for rejected in ["touch file", "touch;printf", "$(touch)"] {
            assert!(CommandTokenPrefix::new(vec![rejected.into()]).is_err());
        }
    }

    #[tokio::test]
    async fn config_always_declares_the_primary_agent() {
        // A spawn with no system prompt still has to leave opencode able to
        // resolve the agent every prompt names, or the turn is rejected.
        let a = OpenCodeAdapter;
        let dir = tempdir().unwrap();
        a.configure_mcp(dir.path(), &McpConfig::default())
            .await
            .unwrap();

        let s = tokio::fs::read_to_string(dir.path().join(CONFIG_FILENAME))
            .await
            .unwrap();
        let v: Value = serde_json::from_str(&s).unwrap();
        assert!(
            v["agent"][PRIMARY_AGENT_NAME].is_object(),
            "primary agent must be declared: {s}"
        );
        assert!(
            v["agent"][PRIMARY_AGENT_NAME].get("prompt").is_none(),
            "no prompt key when none was configured — opencode keeps its own"
        );
    }

    #[tokio::test]
    async fn config_carries_mcp_headers() {
        let a = OpenCodeAdapter;
        let dir = tempdir().unwrap();

        let mut mcp = McpConfig::default();
        let mut headers = HashMap::new();
        headers.insert("Authorization".to_string(), "Bearer abc".to_string());
        mcp.servers.insert(
            "unc".into(),
            McpServerEntry {
                url: "https://example.com/mcp".into(),
                headers,
            },
        );
        a.configure_mcp(dir.path(), &mcp).await.unwrap();

        let s = tokio::fs::read_to_string(dir.path().join(CONFIG_FILENAME))
            .await
            .unwrap();
        let v: Value = serde_json::from_str(&s).unwrap();
        assert_eq!(
            v["mcp"]["unc"]["headers"]["Authorization"],
            "{env:UNC_MCP_HEADER_0}"
        );
        assert!(!s.contains("Bearer abc"), "header value on disk: {s}");
        assert_eq!(v["mcp"]["unc"]["timeout"], 900000);
        let mut cfg = SpawnConfig::default();
        cfg.harness_settings.native.insert("mcp".into(), json!({"unc": {"type": "remote", "url": "https://example.com/mcp", "timeout": 1200000}}));
        a.configure_harness_settings(dir.path(), &cfg)
            .await
            .unwrap();
        let v: Value = serde_json::from_str(
            &tokio::fs::read_to_string(dir.path().join(CONFIG_FILENAME))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(v["mcp"]["unc"]["timeout"], 1200000);
    }

    /// opencode replaces `{env:VAR}` in the config text before parsing it.
    /// Header values holding `"` or `\` must survive that substitution.
    #[tokio::test]
    async fn header_env_values_survive_textual_substitution() {
        let a = OpenCodeAdapter;
        let dir = tempdir().unwrap();
        let raw = r#"quoted "value" with \ and \n"#;
        let mut mcp = McpConfig::default();
        mcp.servers.insert(
            "unc".into(),
            McpServerEntry {
                url: "https://example.com/mcp".into(),
                headers: HashMap::from([("X-Extra".to_string(), raw.to_string())]),
            },
        );
        a.configure_mcp(dir.path(), &mcp).await.unwrap();
        let mut text = tokio::fs::read_to_string(dir.path().join(CONFIG_FILENAME))
            .await
            .unwrap();
        assert!(!text.contains(raw));
        for header in crate::adapter::mcp_header_env(&mcp) {
            text = text.replace(
                &format!("{{env:{}}}", header.env),
                &a.mcp_header_env_value(&header.value),
            );
        }
        let v: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(v["mcp"]["unc"]["headers"]["X-Extra"], raw);
    }
}
