use super::transport::Reply;
use regex::Regex;
use serde_json::{json, Value};
use std::sync::OnceLock;

fn re(pattern: &'static str) -> Regex {
    Regex::new(pattern).expect("constant CI log regex")
}
fn redact(value: &str) -> String {
    static PARAM: OnceLock<Regex> = OnceLock::new();
    static TOKENS: OnceLock<Regex> = OnceLock::new();
    let value = PARAM
        .get_or_init(|| re(r#"(?i)\b(token=)[^\s&"'\x60]+"#))
        .replace_all(value, "${1}[redacted]");
    let value = TOKENS
        .get_or_init(|| re(concat!(
            r#"\b(?:whsec_[A-Za-z0-9+/_-]+=*|_gitlab_session=[^\s;"'\x60]+|eyJ[\w-]{2,}(?:\.[\w-]*){0,2}|(?:"#,
            r"ghp_|gho_|ghs_|ghu_|ghr_|github_pat_|",
            r"glpat-|gloas-|glsoat-|gldt-|glrt-|glrtr-|glcbt-|glptt-|glft-|glimt-|glagent-|glwt-|glffct-",
            r")[\w-]+)"
        )))
        .replace_all(&value, "[redacted]");
    String::from_utf8_lossy(&crate::redaction::redact_bytes(value.as_bytes())).into_owned()
}
#[derive(Clone)]
struct Line {
    source: String,
    text: Option<String>,
}
fn lines(raw: &str) -> Vec<Line> {
    let timestamp =
        re(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z\s+(?:\d{2,}[A-Z]\w*(?:\+|\s*))?");
    let section = re(r"(?:section_start|section_end):\d+:[\w.-]+(?:\[[^\]]*\])?");
    let prefix = re(r"^##\[(?:group|endgroup|error|warning|notice|debug|command)\]");
    let action = re(r"^##\[(?:start|end)-action[\s\]]");
    let workflow = re(
        r"^::(?:group|endgroup|error|warning|notice|debug|set-output|save-state|add-mask|stop-commands|set-env|add-path|echo)(?:\s.*|::.*)?$",
    );
    raw.split('\n')
        .map(|raw| {
            let raw = raw.strip_suffix('\r').unwrap_or(raw);
            let source = timestamp.replace(raw, "").into_owned();
            let line = raw.rsplit('\r').next().unwrap_or(raw);
            let started = !line.trim().is_empty();
            let line = timestamp.replace(line, "");
            let bytes = strip_ansi_escapes::strip(line.as_bytes());
            let line = String::from_utf8_lossy(&bytes);
            let line = section.replace_all(&line, "");
            let text = if workflow.is_match(&line) || action.is_match(&line) {
                None
            } else {
                let line = redact(prefix.replace(&line, "").trim_end());
                if line.is_empty() && started {
                    None
                } else {
                    Some(line)
                }
            };
            Line { source, text }
        })
        .collect()
}
fn join(lines: &[Line]) -> String {
    let mut result = Vec::new();
    let mut blank = false;
    for line in lines {
        if let Some(text) = &line.text {
            if text.is_empty() && blank {
                continue;
            }
            blank = text.is_empty();
            result.push(text.as_str());
        }
    }
    result.join("\n").trim_matches('\n').into()
}
fn plain(value: &str) -> String {
    let bytes = strip_ansi_escapes::strip(value.as_bytes());
    redact(String::from_utf8_lossy(&bytes).trim())
}
fn gitlab_step(lines: &[Line]) -> Option<Value> {
    let script = re(r"^(?:\x1b\[0K)*section_(start|end):\d+:(step_script|build_script)\b");
    let after = re(
        r"^(?:\x1b\[0K)*section_start:\d+:(?:after_script|upload_artifacts_on_(?:success|failure)|archive_cache(?:_on_failure)?|cleanup_file_variables)\b",
    );
    let command = re(r"^(?:\x1b\[0K)*\x1b\[32;1m\$ ");
    let mut start = None;
    let mut end = lines.len();
    for (i, line) in lines.iter().enumerate() {
        if start.is_some() && end == lines.len() && after.is_match(&line.source) {
            end = i;
            continue;
        }
        if let Some(c) = script.captures(&line.source) {
            if &c[1] == "start" {
                start = Some(i);
                end = lines.len();
            } else if start.is_some() {
                end = i;
            }
        }
    }
    let start = start?;
    let commands = lines[start + 1..end]
        .iter()
        .enumerate()
        .filter(|(_, l)| command.is_match(&l.source))
        .map(|(i, l)| {
            (
                start + 1 + i,
                plain(&l.source).trim_start_matches("$ ").to_owned(),
            )
        })
        .collect::<Vec<_>>();
    let Some((index, last)) = commands.last() else {
        return Some(json!({"command":null,"logText":join(&lines[start+1..end])}));
    };
    let mut cds = commands[..commands.len() - 1]
        .iter()
        .filter(|(_, c)| c == "cd" || c.starts_with("cd "))
        .map(|(_, c)| c.clone())
        .collect::<Vec<_>>();
    cds.push(last.clone());
    Some(json!({"command":cds.join(" && "),"logText":join(&lines[*index..end])}))
}
fn github_step(lines: &[Line]) -> Option<Value> {
    let header = re(r"^##\[group\]Run (.*)$");
    let action = re(r"^##\[(?:start|end)-action[\s\]]");
    let exit = re(r"^##\[error\]Process completed with exit code \d+\.?$");
    let mut steps: Vec<(String, Vec<Line>, bool)> = Vec::new();
    let mut current = None;
    for line in lines {
        if let Some(c) = header.captures(&line.source) {
            steps.push((plain(&c[1]), vec![], false));
            current = Some(steps.len() - 1);
            continue;
        }
        let Some(index) = current else {
            continue;
        };
        if action.is_match(&line.source)
            || line
                .text
                .as_deref()
                .is_some_and(|t| t == "Post job cleanup." || t == "Prepare all required actions")
        {
            current = None;
            continue;
        }
        if line.source.starts_with("##[error]") {
            steps[index].2 = true;
        }
        if !exit.is_match(&line.source) {
            steps[index].1.push(line.clone());
        }
    }
    let failed = steps.into_iter().filter(|s| s.2).collect::<Vec<_>>();
    if failed.is_empty() {
        return None;
    }
    if failed.len() > 1 {
        return Some(
            json!({"command":null,"logText":failed.iter().map(|s|format!("▶ {}\n{}",s.0,join(&s.1))).collect::<Vec<_>>().join("\n\n")}),
        );
    }
    let (_, lines, _) = &failed[0];
    let mut script = Vec::new();
    let mut shell = false;
    for line in lines {
        if line.source.starts_with("##[endgroup]") {
            break;
        }
        let text = line.text.as_deref().unwrap_or("");
        if text.starts_with("shell: ") {
            shell = true;
            break;
        }
        script.push(text);
    }
    Some(
        json!({"command":if shell&&!script.is_empty() {Some(script.join("\n"))} else {None},"logText":join(lines)}),
    )
}
pub(super) fn split(reply: Reply) -> Value {
    let raw = String::from_utf8_lossy(&reply.bytes);
    let lines = lines(&raw);
    let text = join(&lines);
    let mut result = json!({});
    if !text.is_empty() {
        result["logText"] = json!(text);
    }
    if let Some(step) = gitlab_step(&lines)
        .or_else(|| github_step(&lines))
        .filter(|s| s["logText"].as_str().is_some_and(|s| !s.is_empty()))
    {
        result["failedStep"] = step;
    }
    if reply.truncated {
        result["logTruncated"] = json!(true);
    }
    result
}
pub(super) fn test_message(raw: &str) -> String {
    let cleaned = join(&lines(raw));
    let path_line = re(r"^\s*(?:[^:]{1,60}:\s+)?(\S+)\s*$");
    let artifact_path =
        re(r"^(?:\S*/)?(?:test-results|playwright-report|blob-report)/\S*$|^/tmp/\S+$");
    let artifact = re(
        r"^\s*Usage:\s*$|\bplaywright\s+show-(?:trace|report)\s+\S|^\s*\[\[ATTACHMENT\|[^\]]*\]\]\s*$|(?i)^\s*\w+ report written to \S+\s*$",
    );
    let attachment = re(r"^\s*attachment #\d+: .*─");
    let rule = re(r"^\s*─{3,}\s*$");
    let mut kept = Vec::new();
    let mut block_start = None;
    for line in cleaned.lines() {
        if block_start.is_none() && attachment.is_match(line) {
            block_start = Some(kept.len());
            kept.push(line);
            continue;
        }
        if let Some(start) = block_start {
            if rule.is_match(line) {
                if kept[start + 1..]
                    .iter()
                    .all(|line: &&str| line.trim().is_empty())
                {
                    kept.truncate(start);
                } else {
                    kept.push(line);
                }
                block_start = None;
                continue;
            }
        }
        if artifact.is_match(line)
            || path_line
                .captures(line)
                .is_some_and(|capture| artifact_path.is_match(&capture[1]))
        {
            continue;
        }
        kept.push(line);
    }
    let cleaned = kept.join("\n").trim().to_owned();
    let chars = cleaned.chars().collect::<Vec<_>>();
    if chars.len() <= 4000 {
        cleaned
    } else {
        format!(
            "{}\n…\n{}",
            chars[..1998].iter().collect::<String>(),
            chars[chars.len() - 1998..].iter().collect::<String>()
        )
    }
}
