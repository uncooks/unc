//! Shared command-guardrail matcher for providers whose denial text the
//! runtime controls through a JavaScript hook: the Claude PreToolUse helper
//! and the opencode `tool.execute.before` plugin. Both embed the same matcher
//! source (`command_guardrail_matcher.js`) and the same per-prefix messages
//! from [`GuardrailPolicy::denial_rules`], so a denial names the guardrail,
//! the matched prefix and the reason in either provider.
//!
//! The native deny rules stay the enforcement. These hooks only run first so
//! the agent sees why a command was blocked, including a guardrailed command
//! inside a chained or compound command.

use crate::types::{AdapterError, GuardrailPolicy, Result};

/// Marker every hook denial line starts with.
pub(crate) const DENIAL_MARKER: &str = "UNC_COMMAND_POLICY_DENIED";

pub(crate) const MATCHER_JS: &str = include_str!("command_guardrail_matcher.js");

fn rules_json(policy: &GuardrailPolicy) -> Result<String> {
    let rules: Vec<serde_json::Value> = policy
        .denial_rules()
        .into_iter()
        .map(|(command, message)| serde_json::json!({ "command": command, "message": message }))
        .collect();
    serde_json::to_string(&rules).map_err(|error| {
        AdapterError::Other(format!("serialize command guardrails: {error}")).into()
    })
}

/// Shared JS that turns matcher hits into denial lines.
const DENIAL_LINES_JS: &str = r#"function uncGuardrailDenialLines(command) {
  return uncGuardrailDenials(command, rules).map(
    (denial) => `UNC_COMMAND_POLICY_DENIED: ${denial.message} (in subcommand \`${denial.excerpt}\`)`,
  );
}
"#;

/// Claude PreToolUse helper. Claude passes one event as JSON on stdin; exit
/// code 2 with stderr is fed back to the model as the tool error. Claude runs
/// PreToolUse hooks before it evaluates `permissions.deny`.
pub(crate) fn render_claude_hook(policy: &GuardrailPolicy, node: Option<&str>) -> Result<String> {
    let shebang = node.unwrap_or("/usr/bin/env node");
    let rules = rules_json(policy)?;
    Ok(format!(
        r#"#!{shebang}
// Generated and owned by the unc runtime.
"use strict";
const rules = {rules};
{MATCHER_JS}
{DENIAL_LINES_JS}
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {{
  let event;
  try {{
    event = JSON.parse(input);
  }} catch (_) {{
    console.error("{DENIAL_MARKER}: malformed PreToolUse input");
    process.exit(2);
  }}
  const command = event && event.tool_input && event.tool_input.command;
  if (typeof command !== "string") {{
    console.error("{DENIAL_MARKER}: Bash command missing from PreToolUse input");
    process.exit(2);
  }}
  const lines = uncGuardrailDenialLines(command);
  if (lines.length > 0) {{
    console.error(lines.join("\n"));
    process.exit(2);
  }}
}});
"#
    ))
}

/// opencode plugin module. opencode loads `<config dir>/plugin/*.js` and runs
/// `tool.execute.before` ahead of the tool's own permission check, so the
/// thrown error is the denial the model sees.
pub(crate) fn render_opencode_plugin(policy: &GuardrailPolicy) -> Result<String> {
    let rules = rules_json(policy)?;
    Ok(format!(
        r#"// Generated and owned by the unc runtime.
const rules = {rules};
{MATCHER_JS}
{DENIAL_LINES_JS}
export default async function uncCommandGuardrails() {{
  return {{
    "tool.execute.before": async (input, output) => {{
      if (!input || input.tool !== "bash") return;
      const command = output && output.args && output.args.command;
      if (typeof command !== "string") return;
      const lines = uncGuardrailDenialLines(command);
      if (lines.length > 0) throw new Error(lines.join("\n"));
    }},
  }};
}}
"#
    ))
}

#[cfg(test)]
pub(crate) mod tests {
    use std::io::Write;
    use std::process::{Command, Stdio};

    use crate::types::{CommandGuardrailLabel, CommandTokenPrefix, GuardrailPolicy};

    pub(crate) fn labelled_policy(entries: &[(&[&str], &str, &str)]) -> GuardrailPolicy {
        let prefixes = entries
            .iter()
            .map(|(tokens, _, _)| {
                CommandTokenPrefix::new(tokens.iter().map(|token| token.to_string()).collect())
                    .unwrap()
            })
            .collect();
        let labels = entries
            .iter()
            .map(|(_, name, reason)| {
                CommandGuardrailLabel::new(name.to_string(), reason.to_string()).unwrap()
            })
            .collect();
        GuardrailPolicy::with_labels(prefixes, labels).unwrap()
    }

    /// Runs `uncGuardrailDenials` in Node for every input. `None` when Node
    /// is not installed: the regular runtime test image has no provider
    /// prerequisites.
    pub(crate) fn node_denials(
        policy: &GuardrailPolicy,
        inputs: &[&str],
    ) -> Option<Vec<Vec<serde_json::Value>>> {
        let script = format!(
            "const rules = {};\n{}\nconst inputs = JSON.parse(require('fs').readFileSync(0, 'utf8'));\nprocess.stdout.write(JSON.stringify(inputs.map((c) => uncGuardrailDenials(c, rules))));\n",
            super::rules_json(policy).unwrap(),
            super::MATCHER_JS
        );
        let mut child = match Command::new("node")
            .arg("-e")
            .arg(script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
        {
            Ok(child) => child,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return None,
            Err(error) => panic!("failed to run node: {error}"),
        };
        child
            .stdin
            .take()
            .unwrap()
            .write_all(serde_json::to_string(inputs).unwrap().as_bytes())
            .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "matcher failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        Some(serde_json::from_slice(&output.stdout).unwrap())
    }

    pub(crate) fn node_available() -> bool {
        Command::new("node")
            .arg("--version")
            .output()
            .map(|output| output.status.success())
            .unwrap_or(false)
    }

    const DENY: &[&str] = &[
        "sleep",
        "sleep 1",
        "sleep>/tmp/x",
        "sleep'' x",
        "sleep$IFS x",
        "sleep\tx",
        "sleep{,x}",
        "docker run x && for i in $(seq 1 30); do pg_isready && break; sleep 1; done",
        "a; sleep 1",
        "a || sleep 1",
        "a | sleep 1",
        "a & sleep 1",
        "echo hi |& sleep 1",
        "(sleep 1)",
        "echo $(sleep 1)",
        "echo `sleep 1`",
        "echo \"$(sleep 1)\"",
        "diff <(sleep 1) x",
        "if x; then sleep 1; fi",
        "if sleep 1; then :; fi",
        "while x; do sleep 1; done",
        "case $x in a) sleep 1;; esac",
        "case a in a) echo;; b) sleep 1;; esac",
        "f() { sleep 1; }",
        "FOO=1 sleep 1",
        "2>/dev/null sleep 1",
        "time sleep 1",
        "time -p sleep 1",
        "time -p -- sleep 1",
        "coproc sleep 1",
        "coproc W { sleep 1; }",
        "coproc W (sleep 1)",
        "nohup sleep 1 &",
        "! sleep 1",
        "{ sleep 1; }",
        "items=($(sleep 1))",
        "(( $(sleep 1) ))",
        "echo $((1 + $(sleep 1)))",
        "[[ $(sleep 1) ]]",
        "echo ${x:-$(sleep 1)}",
        "for i in $(sleep 1); do :; done",
        "for x do sleep 1; done",
        "for x\ndo sleep 1; done",
        "for x in a b\ndo sleep 1\ndone",
        "for x in do; do sleep 1; done",
        "for ((i = 0; i < 2; i++)) do sleep 1; done",
        "for ((i = 0; i < 2; i++)); do sleep 1; done",
        "select x in a; do sleep 1; done",
        "cat <<EOF\n$(sleep 1)\nEOF",
        "cat <<EOF; sleep 1\nbody\nEOF",
        "echo a\nsleep 1",
        "echo hi && \\\nsleep 1",
    ];

    const ALLOW: &[&str] = &[
        "sleepy",
        "echo sleep",
        "printf ok",
        "echo \"a; sleep 1\"",
        "echo 'a && sleep 1'",
        "echo \\; sleep",
        "echo $'a\\' sleep'",
        "# sleep 1",
        "echo x # ; sleep 1",
        "x=sleep",
        "items=(sleep 1)",
        "for sleep in 1 2; do echo \"$sleep\"; done",
        "select sleep in a; do break; done",
        "for x in do sleep; do printf '%s\\n' \"$x\"; done",
        "select x in do sleep; do break; done",
        "for x in a do sleep\ndo echo \"$x\"; done",
        "case sleep in sleep) echo hi;; esac",
        "function sleep { echo; }",
        "sleep() { echo; }",
        "(( sleep + 1 ))",
        "[[ sleep == x ]]",
        "cat <<< sleep",
        "ls !(sleep)",
        "coproc worker sleep 1",
        "cat <<'EOF'\n$(sleep 1)\nEOF",
        "cat <<-\"EOF\"\n\t$(sleep 1)\n\tEOF\necho done",
        "cat <<\\EOF\n`sleep 1`\nEOF",
        "cat <<EOF\nsleep 1\nEOF",
    ];

    fn sleep_policy() -> GuardrailPolicy {
        labelled_policy(&[(&["sleep"], "no sleep", "it hangs your turn")])
    }

    #[test]
    fn matcher_denies_command_names_anywhere_in_the_script() {
        let policy = sleep_policy();
        let Some(results) = node_denials(&policy, DENY) else {
            return;
        };
        for (input, denials) in DENY.iter().zip(results) {
            assert_eq!(denials.len(), 1, "{input:?} must be denied: {denials:?}");
            assert_eq!(
                denials[0]["message"],
                "command guardrail \"no sleep\" blocks `sleep`: it hangs your turn",
                "{input:?}"
            );
        }
    }

    #[test]
    fn matcher_allows_data_words_named_like_a_guardrail() {
        let policy = sleep_policy();
        let Some(results) = node_denials(&policy, ALLOW) else {
            return;
        };
        for (input, denials) in ALLOW.iter().zip(results) {
            assert!(denials.is_empty(), "{input:?} must be allowed: {denials:?}");
        }
    }

    #[test]
    fn matcher_reports_each_overlapping_guardrail_with_its_subcommand() {
        let policy = labelled_policy(&[
            (&["git", "push"], "no push", "the control plane pushes"),
            (&["git"], "no git", "read only"),
        ]);
        let Some(results) = node_denials(&policy, &["cd x && git push origin main; echo done"])
        else {
            return;
        };
        let messages: Vec<_> = results[0]
            .iter()
            .map(|denial| {
                (
                    denial["message"].as_str().unwrap().to_string(),
                    denial["excerpt"].as_str().unwrap().to_string(),
                )
            })
            .collect();
        assert_eq!(
            messages,
            vec![
                (
                    "command guardrail \"no push\" blocks `git push`: the control plane pushes"
                        .to_string(),
                    "git push origin main".to_string()
                ),
                (
                    "command guardrail \"no git\" blocks `git`: read only".to_string(),
                    "git push origin main".to_string()
                ),
            ]
        );
    }

    #[test]
    fn matcher_checks_wrapper_commands_before_what_they_run() {
        let policy = labelled_policy(&[
            (&["nohup"], "no nohup", "stays attached"),
            (&["time"], "no time", "use the profiler"),
            (&["coproc"], "no coproc", "no background jobs"),
            (&["sleep"], "no sleep", "it hangs your turn"),
        ]);
        let inputs = [
            "nohup make",
            "time -p make",
            "coproc W { make; }",
            "a && nohup sleep 1",
            "coproc nohup make",
            "echo nohup time coproc",
        ];
        let Some(results) = node_denials(&policy, &inputs) else {
            return;
        };
        let names: Vec<Vec<String>> = results
            .iter()
            .map(|denials| {
                denials
                    .iter()
                    .map(|denial| {
                        let message = denial["message"].as_str().unwrap();
                        message.split('"').nth(1).unwrap().to_string()
                    })
                    .collect()
            })
            .collect();
        assert_eq!(
            names,
            vec![
                vec!["no nohup"],
                vec!["no time"],
                vec!["no coproc"],
                vec!["no nohup", "no sleep"],
                vec!["no coproc", "no nohup"],
                Vec::<&str>::new(),
            ]
        );
    }

    #[test]
    fn excerpt_is_one_bounded_line() {
        let policy = sleep_policy();
        let long = format!("sleep {}", "x".repeat(400));
        let Some(results) = node_denials(&policy, &["sleep \\\n  1", long.as_str()]) else {
            return;
        };
        assert_eq!(results[0][0]["excerpt"], "sleep \\ 1");
        let excerpt = results[1][0]["excerpt"].as_str().unwrap();
        assert_eq!(excerpt.chars().count(), 200);
        assert!(excerpt.ends_with('\u{2026}'));
    }
}
