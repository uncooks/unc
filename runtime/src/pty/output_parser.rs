/// Strip ANSI escapes from a byte slice; best-effort for PTY streams.
pub fn strip_ansi_bytes(input: &[u8]) -> Vec<u8> {
    strip_ansi_escapes::strip(input)
}

/// Strip ANSI and decode as UTF-8 lossy.
pub fn strip_ansi_to_string(input: &[u8]) -> String {
    let cleaned = strip_ansi_bytes(input);
    String::from_utf8_lossy(&cleaned).into_owned()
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
}
