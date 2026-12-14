//! Deterministic formatting for shared JSON fixture generators.
pub(crate) fn formatted_json(value: &impl serde::Serialize) -> Result<String, String> {
    let pretty = serde_json::to_string_pretty(value).map_err(|error| error.to_string())?;
    let mut lines: Vec<String> = pretty.lines().map(str::to_string).collect();
    // Innermost arrays compact first, so a nested scalar array such as
    // `[["git", "push"]]` collapses the way oxfmt prints it.
    loop {
        let compacted = compact_scalar_arrays(&lines);
        if compacted == lines {
            break;
        }
        lines = compacted;
    }
    let mut output = String::with_capacity(pretty.len() + 1);
    for line in lines {
        output.push_str(&line);
        output.push('\n');
    }
    Ok(output)
}

/// One pass that puts every array of scalars or already compacted arrays on
/// one line when it fits in 80 columns.
fn compact_scalar_arrays(lines: &[String]) -> Vec<String> {
    let is_compact_array = |line: &str| {
        let line = line.trim();
        line.starts_with('[') && (line.ends_with(']') || line.ends_with("],"))
    };
    let mut output = Vec::with_capacity(lines.len());
    let mut index = 0;
    while index < lines.len() {
        let line = &lines[index];
        if line.trim_end().ends_with('[') {
            let mut end = index + 1;
            while end < lines.len()
                && !lines[end].trim_start().starts_with('{')
                && (!lines[end].trim_start().starts_with('[') || is_compact_array(&lines[end]))
                && !lines[end].trim_start().starts_with(']')
            {
                end += 1;
            }
            if end > index + 1 && end < lines.len() && lines[end].trim_start().starts_with(']') {
                let items = lines[index + 1..end]
                    .iter()
                    .map(|item| item.trim())
                    .collect::<Vec<_>>()
                    .join(" ");
                let closing = lines[end].trim();
                let compact = format!("{line}{items}{closing}");
                if compact.len() <= 80 {
                    output.push(compact);
                    index = end + 1;
                    continue;
                }
            }
        }
        output.push(line.clone());
        index += 1;
    }
    output
}
