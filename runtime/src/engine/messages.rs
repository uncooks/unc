//! All system messages injected into agent PTYs from the runtime.
//!
//! Single source of truth for every string the runtime sends as a system nudge.
//! Every `pub` item is rendered into `messages.catalogue.json`, which the app's
//! `Agent messages` catalogue generator reads.

/// Runtime recovery input for an interrupted agent turn.
pub const RECOVERY_CONTINUE_NUDGE: &str = "continue";

/// Correction sent when an agent repeats a native wait after terminal evidence.
pub const NATIVE_WAIT_CORRECTION: &str = "Stop polling, end your turn.";

/// Build the background-tasks nudge sent to an agent after 5 minutes of PTY
/// inactivity while it has background work.
///
/// `pids` are the CLI's own background shells (its marked direct children),
/// listed without command lines so the message stays a few lines long. When
/// the list is empty the agent is told to use `/bashes` or Ctrl+B.
pub fn background_tasks_nudge(pids: &[u32]) -> String {
    let mut msg = String::from(
        "You have background tasks running and no progress has been made for 5 minutes.",
    );

    if pids.is_empty() {
        msg.push_str(
            "\n\nNo child processes were visible to the runtime — \
             try `/bashes` or Ctrl+B to list and kill background shells.",
        );
    } else {
        let listed: Vec<String> = pids.iter().map(u32::to_string).collect();
        msg.push_str(&format!(
            "\n\nBackground shell PIDs still running: {}.",
            listed.join(", ")
        ));
    }

    msg.push_str(
        "\n\nPlease stop all background tasks now unless you're waiting for their results.",
    );
    msg
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Golden rendering of every `pub` item above, read by the control plane
    /// agent message catalogue.
    const CATALOGUE_PATH: &str = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/engine/messages.catalogue.json"
    );

    fn catalogue() -> String {
        let value = serde_json::json!({
            "background_tasks_nudge": {
                "pids": background_tasks_nudge(&[2130537, 2130602]),
                "no_pids": background_tasks_nudge(&[]),
            },
            "RECOVERY_CONTINUE_NUDGE": { "value": RECOVERY_CONTINUE_NUDGE },
            "NATIVE_WAIT_CORRECTION": { "value": NATIVE_WAIT_CORRECTION },
        });
        format!(
            "{}\n",
            serde_json::to_string_pretty(&value).expect("catalogue JSON")
        )
    }

    #[test]
    fn catalogue_file_matches_formatters() {
        let expected = catalogue();
        if std::env::var_os("UNC_UPDATE_AGENT_MESSAGES").is_some() {
            std::fs::write(CATALOGUE_PATH, &expected).expect("write catalogue");
            return;
        }
        let actual = std::fs::read_to_string(CATALOGUE_PATH).unwrap_or_default();
        assert!(
            actual == expected,
            "{CATALOGUE_PATH} is stale: run `UNC_UPDATE_AGENT_MESSAGES=1 cargo test --lib engine::messages`, \
             then regenerate the Agent messages document with `pnpm --dir app docs:agent-messages`"
        );
    }

    #[test]
    fn empty_processes_suggests_bashes() {
        let msg = background_tasks_nudge(&[]);
        assert!(
            msg.contains("No child processes were visible"),
            "msg: {msg}"
        );
        assert!(msg.contains("/bashes"), "msg: {msg}");
        assert!(msg.ends_with(
            "background shells.\n\nPlease stop all background tasks now unless you're waiting for their results."
        ), "msg: {msg}");
    }

    #[test]
    fn pids_are_listed_without_cmdlines() {
        let msg = background_tasks_nudge(&[1234, 5678]);
        assert_eq!(
            msg,
            "You have background tasks running and no progress has been made for 5 minutes.\n\n\
             Background shell PIDs still running: 1234, 5678.\n\n\
             Please stop all background tasks now unless you're waiting for their results."
        );
    }

    #[test]
    fn recovery_continue_nudge_is_canonical() {
        assert_eq!(RECOVERY_CONTINUE_NUDGE, "continue");
    }

    #[test]
    fn native_wait_correction_is_canonical() {
        assert_eq!(NATIVE_WAIT_CORRECTION, "Stop polling, end your turn.");
    }
}
