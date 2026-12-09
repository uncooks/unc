/// Strip ANSI escapes from a byte slice; best-effort for PTY streams.
pub fn strip_ansi_bytes(input: &[u8]) -> Vec<u8> {
    strip_ansi_escapes::strip(input)
}

/// Strip ANSI and decode as UTF-8 lossy.
pub fn strip_ansi_to_string(input: &[u8]) -> String {
    let cleaned = strip_ansi_bytes(input);
    String::from_utf8_lossy(&cleaned).into_owned()
}

/// Append complete lines from `chunk` to `line_buf`; returns newly completed lines.
pub fn extract_lines(buffer: &mut String, chunk: &str) -> Vec<String> {
    buffer.push_str(chunk);
    let mut lines = Vec::new();
    while let Some(pos) = buffer.find('\n') {
        let line = buffer[..pos].trim_end_matches('\r').to_string();
        buffer.drain(..=pos);
        lines.push(line);
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_color_codes() {
        let raw = b"\x1b[31mhello\x1b[0m\n";
        let s = strip_ansi_to_string(raw);
        assert_eq!(s.trim(), "hello");
    }

    #[test]
    fn extract_lines_splits() {
        let mut buf = String::new();
        let a = extract_lines(&mut buf, "a\nb");
        assert_eq!(a, vec!["a".to_string()]);
        let b = extract_lines(&mut buf, "\nc\n");
        assert_eq!(b, vec!["b".to_string(), "c".to_string()]);
        assert!(buf.is_empty());
    }
}
