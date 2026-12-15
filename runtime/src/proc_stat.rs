use std::{io, path::Path};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Stat {
    pub state: u8,
    pub ppid: u32,
    pub nice: i32,
    pub start_time: u64,
    pub utime: u64,
    pub stime: u64,
    pub rss_pages: i64,
}

impl Stat {
    pub fn is_alive(self) -> bool {
        !matches!(self.state, b'Z' | b'X' | b'x')
    }
}

pub(crate) fn read_stat(path: &Path) -> io::Result<Stat> {
    let bytes = std::fs::read(path)?;
    parse_stat(&bytes)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "invalid proc stat"))
}

/// Linux stat fields start at 3 after the last ')'. The command name can
/// contain spaces, parentheses, or non-UTF-8 bytes.
pub(crate) fn parse_stat(stat: &[u8]) -> Option<Stat> {
    let fields = stat.get(stat.iter().rposition(|&b| b == b')')? + 1..)?;
    let fields = std::str::from_utf8(fields).ok()?;
    let mut fields = fields.split_ascii_whitespace();
    let [state] = *fields.next()?.as_bytes() else {
        return None;
    };
    Some(Stat {
        state,
        ppid: fields.next()?.parse().ok()?,
        utime: fields.nth(9)?.parse().ok()?,
        stime: fields.next()?.parse().ok()?,
        nice: fields.nth(3)?.parse().ok()?,
        start_time: fields.nth(2)?.parse().ok()?,
        rss_pages: fields.nth(1)?.parse().ok()?,
    })
}
