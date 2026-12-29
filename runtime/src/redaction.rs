//! Process-lifetime secret matching and execution-scoped streaming redaction.

use std::collections::{BTreeSet, HashMap};
use std::ops::Range;
use std::sync::{Arc, OnceLock, RwLock};
use std::time::{Duration, Instant};

use serde_json::Value;

pub const REDACTED: &[u8] = b"[redacted]";
pub const MASKED_FLUSH_DELAY: Duration = Duration::from_millis(100);
const MASKED: u8 = 1;
const MASK_START: u8 = 2;

pub(crate) fn global() -> &'static Redactor {
    static GLOBAL: OnceLock<Redactor> = OnceLock::new();
    GLOBAL.get_or_init(Redactor::default)
}

/// Register an opened value for the lifetime of the process. Values shorter than
/// [`MIN_SECRET_BYTES`] are not registered.
pub fn register(secret: &[u8]) -> Result<(), RedactionCapacityExceeded> {
    global().register(secret)
}

/// Shorter values are too common to register: each would rewrite every
/// occurrence of its bytes in logs, streams and protocol content, including
/// level names.
pub const MIN_SECRET_BYTES: usize = 8;
pub const MAX_NEEDLES: usize = 250_000;
pub const MAX_NEEDLE_BYTES: usize = 32 * 1024 * 1024;
pub const CAPACITY_ERROR_CODE: &str = "redaction_capacity_exceeded";
pub const CAPACITY_ERROR_MESSAGE: &str = "runtime redaction registry is full";

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("runtime redaction registry is full")]
pub struct RedactionCapacityExceeded;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RegistrySize {
    pub needles: usize,
    pub bytes: usize,
    pub full: bool,
}

pub fn size() -> RegistrySize {
    global().size()
}

/// Replace the union of all matching byte ranges, including overlapping matches.
pub fn redact_bytes(bytes: &[u8]) -> Vec<u8> {
    global().redact_bytes(bytes)
}

/// Redact designated protocol content fields while retaining structural values.
/// Accepts a signal, a signal envelope, or a complete CommandAck message.
/// Streaming callers must use StreamRedactor and split frames after redaction.
pub fn redact_content_json(value: &mut Value) {
    global().redact_content_json(value);
}

/// A shared registry. Separate instances keep tests independent of process secrets.
#[derive(Clone, Default)]
pub struct Redactor {
    registry: Arc<RwLock<Registry>>,
}

struct Registry {
    count: usize,
    bytes: usize,
    full: bool,
    full_announced: bool,
    min_secret_bytes: usize,
    /// The longest spelling of any needle that a scan can match.
    longest: usize,
    max_needles: usize,
    max_bytes: usize,
    matcher: Matcher,
}

impl Default for Registry {
    fn default() -> Self {
        Self {
            count: 0,
            bytes: 0,
            full: false,
            full_announced: false,
            min_secret_bytes: MIN_SECRET_BYTES,
            longest: 0,
            max_needles: MAX_NEEDLES,
            max_bytes: MAX_NEEDLE_BYTES,
            matcher: Matcher::default(),
        }
    }
}

impl std::fmt::Debug for Redactor {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Redactor").finish_non_exhaustive()
    }
}

impl Redactor {
    /// Values also match their string Debug escapes. LF-containing values
    /// match terminal CR runs before each LF. Values shorter than
    /// [`MIN_SECRET_BYTES`] succeed without adding an entry, like empty ones.
    pub fn register(&self, secret: &[u8]) -> Result<(), RedactionCapacityExceeded> {
        // Drop the write guard before logging. Log sinks acquire read guards.
        let mut registry = self.registry.write().unwrap_or_else(|e| e.into_inner());
        if secret.is_empty() || secret.len() < registry.min_secret_bytes {
            return Ok(());
        }
        let result = Self::register_locked(&mut registry, secret);
        let announce_full = registry.full && !registry.full_announced;
        registry.full_announced |= announce_full;
        drop(registry);
        if announce_full {
            tracing::warn!("runtime redaction registry is full");
        }
        result
    }

    fn register_locked(
        registry: &mut Registry,
        secret: &[u8],
    ) -> Result<(), RedactionCapacityExceeded> {
        if registry.matcher.exact.contains(secret) {
            return Ok(());
        }
        let bytes = registry.bytes.checked_add(secret.len());
        if registry.count >= registry.max_needles
            || bytes.is_none_or(|bytes| bytes > registry.max_bytes)
        {
            registry.mark_full();
            return Err(RedactionCapacityExceeded);
        }
        // Debug on strings escapes control characters, quotes and backslashes,
        // including strings inside arbitrary derived Debug structs and errors.
        let escaped = std::str::from_utf8(secret).ok().and_then(|secret| {
            let debug = format!("{secret:?}");
            let escaped = &debug.as_bytes()[1..debug.len() - 1];
            (escaped != secret.as_bytes()).then(|| escaped.to_vec())
        });
        // Reserve every index before publishing any representation.
        let normalized = secret
            .contains(&b'\n')
            .then(|| normalized_newlines(secret).0);
        let longest = secret.len().max(escaped.as_ref().map_or(0, Vec::len));
        let mut new_terminal = None;
        let mut new_escaped = None;
        let prepared = registry.matcher.exact.prepare(secret).and_then(|_| {
            if let Some(normalized) = &normalized {
                if let Some(terminal) = &mut registry.matcher.terminal {
                    terminal.prepare(normalized)?;
                } else {
                    let mut terminal = PatternIndex::default();
                    terminal.prepare(normalized)?;
                    new_terminal = Some(terminal);
                }
            }
            if let Some(escaped) = &escaped {
                if let Some(index) = &mut registry.matcher.escaped {
                    index.prepare(escaped)?;
                } else {
                    let mut index = PatternIndex::default();
                    index.prepare(escaped)?;
                    new_escaped = Some(index);
                }
            }
            Ok(())
        });
        if let Err(error) = prepared {
            registry.mark_full();
            return Err(error);
        }
        registry.matcher.exact.insert(secret);
        if let Some(escaped) = escaped {
            if let Some(index) = new_escaped {
                registry.matcher.escaped = Some(index);
            }
            registry.matcher.escaped.as_mut().unwrap().insert(&escaped);
        }
        if let Some(normalized) = normalized {
            if let Some(terminal) = new_terminal {
                registry.matcher.terminal = Some(terminal);
            }
            registry
                .matcher
                .terminal
                .as_mut()
                .unwrap()
                .insert(&normalized);
        }
        registry.matcher.max_cr_run = registry.matcher.max_cr_run.max(
            secret
                .split(|byte| *byte != b'\r')
                .map(<[u8]>::len)
                .max()
                .unwrap_or(0),
        );
        registry.count += 1;
        registry.longest = registry.longest.max(longest);
        registry.bytes = bytes.unwrap();
        if registry.count == registry.max_needles || registry.bytes == registry.max_bytes {
            registry.mark_full();
        }
        Ok(())
    }

    pub fn size(&self) -> RegistrySize {
        let registry = self.registry.read().unwrap_or_else(|e| e.into_inner());
        RegistrySize {
            needles: registry.count,
            bytes: registry.bytes,
            full: registry.full,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_capacity(max_needles: usize, max_bytes: usize) -> Self {
        Self {
            registry: Arc::new(RwLock::new(Registry {
                max_needles,
                max_bytes,
                ..Registry::default()
            })),
        }
    }

    /// The process registry never admits needles this short. Use it only for a
    /// registry of its own, where masking ordinary text is acceptable.
    pub(crate) fn with_min_secret_bytes(self, min_secret_bytes: usize) -> Self {
        self.registry
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .min_secret_bytes = min_secret_bytes;
        self
    }

    fn matcher(&self) -> std::sync::RwLockReadGuard<'_, Registry> {
        self.registry.read().unwrap_or_else(|e| e.into_inner())
    }

    pub fn redact_bytes(&self, bytes: &[u8]) -> Vec<u8> {
        let mut masked = vec![0; bytes.len()];
        self.mark(bytes, &mut masked);
        render(bytes, &masked)
    }

    /// Mask `spans` and every match of any of `redactors` in one captured
    /// output, then render once. All of them see the original bytes, so masking
    /// one match cannot hide another that overlaps it. A partial match at the
    /// end is masked too: the writer may have been killed inside a value.
    ///
    /// With `lost_start`, `bytes` is the tail of a longer output and may begin
    /// inside a value or URL that can no longer be recognized. What could belong
    /// to one is left out: the first line, and as many bytes as the longest
    /// needle has. Those bytes still count as context for what follows them.
    pub(crate) fn redact_capture(
        bytes: &[u8],
        lost_start: bool,
        redactors: &[&Redactor],
        spans: impl IntoIterator<Item = Range<usize>>,
    ) -> Vec<u8> {
        let mut masked = vec![0; bytes.len()];
        for span in spans {
            masked[span.clone()].fill(MASKED);
            masked[span.start] |= MASK_START;
        }
        let mut hold = 0;
        for redactor in redactors {
            hold = hold.max(redactor.mark(bytes, &mut masked));
        }
        masked[bytes.len() - hold..].fill(MASKED);
        let mut shown = 0;
        if lost_start {
            let longest = redactors.iter().map(|r| r.matcher().longest).max();
            // Newlines match any run of carriage returns before them, so those
            // do not count towards a needle's length.
            let past_needle = bytes
                .iter()
                .enumerate()
                .filter(|(_, byte)| **byte != b'\r')
                .nth(longest.unwrap_or(0))
                .map_or(bytes.len(), |(index, _)| index);
            let past_line = bytes
                .iter()
                .position(|byte| *byte == b'\n')
                .map_or(bytes.len(), |newline| newline + 1);
            shown = past_needle.max(past_line);
        }
        render(&bytes[shown..], &masked[shown..])
    }

    // Reacquire for each bounded scan range, including inside one decoded JSON
    // string. Export callers never retain a read lock across a file/member.
    fn mark(&self, bytes: &[u8], masked: &mut [u8]) -> usize {
        let mut ends = retained_ranges(masked);
        let mut hold = 0;
        let mut protected = None;
        let mut run_end = 0;
        for start in (0..bytes.len()).step_by(SCAN_CHUNK) {
            let registry = self.matcher();
            registry.matcher.exact.scan(
                bytes,
                start..(start + SCAN_CHUNK).min(bytes.len()),
                &mut ends,
                &mut hold,
                &mut protected,
                &mut run_end,
                false,
            );
        }
        if self.matcher().matcher.escaped.is_some() {
            let mut protected = None;
            let mut run_end = 0;
            for start in (0..bytes.len()).step_by(SCAN_CHUNK) {
                let registry = self.matcher();
                if let Some(escaped) = &registry.matcher.escaped {
                    escaped.scan(
                        bytes,
                        start..(start + SCAN_CHUNK).min(bytes.len()),
                        &mut ends,
                        &mut hold,
                        &mut protected,
                        &mut run_end,
                        false,
                    );
                }
            }
        }
        apply_ranges(&ends, masked);
        if self.matcher().matcher.terminal.is_none() {
            return hold;
        }
        let (normalized, spans) = normalized_newlines(bytes);
        let mut normalized_masks: Vec<u8> = spans
            .iter()
            .map(|&(start, end)| {
                masked[start..end]
                    .iter()
                    .fold(0, |flags, value| flags | value)
            })
            .collect();
        let mut ends = retained_ranges(&normalized_masks);
        let mut terminal_hold = 0;
        let mut protected = None;
        let mut run_end = 0;
        for start in (0..normalized.len()).step_by(SCAN_CHUNK) {
            let registry = self.matcher();
            if let Some(terminal) = &registry.matcher.terminal {
                terminal.scan(
                    &normalized,
                    start..(start + SCAN_CHUNK).min(normalized.len()),
                    &mut ends,
                    &mut terminal_hold,
                    &mut protected,
                    &mut run_end,
                    false,
                );
            }
        }
        apply_ranges(&ends, &mut normalized_masks);
        for (&flags, &(start, end)) in normalized_masks.iter().zip(&spans) {
            masked[start..end].fill(flags & MASKED);
            masked[start] = flags;
        }
        if terminal_hold > 0 {
            hold = hold.max(bytes.len() - spans[normalized.len() - terminal_hold].0);
        }
        // A trailing CR run can finish any LF prefix in the next push.
        let trailing_cr = bytes
            .iter()
            .rev()
            .take_while(|&&byte| byte == b'\r')
            .count();
        if trailing_cr > 0 {
            let prefix_len = normalized.len() - trailing_cr;
            let mut probe = normalized[..prefix_len].to_vec();
            probe.push(b'\n');
            let mut depth = 0;
            let mut protected = None;
            let mut run_end = 0;
            for start in (0..probe.len()).step_by(SCAN_CHUNK) {
                let registry = self.matcher();
                if let Some(terminal) = &registry.matcher.terminal {
                    terminal.scan(
                        &probe,
                        start..(start + SCAN_CHUNK).min(probe.len()),
                        &mut [],
                        &mut depth,
                        &mut protected,
                        &mut run_end,
                        true,
                    );
                }
            }
            if depth > 0 {
                let start = prefix_len + 1 - depth;
                let raw_start = if start == prefix_len {
                    bytes.len() - trailing_cr
                } else {
                    spans[start].0
                };
                hold = hold.max(bytes.len() - raw_start);
            }
        }
        hold
    }

    pub fn redact_content_json(&self, value: &mut Value) {
        crate::redaction_policy::redact_protocol_content(self, value);
    }

    /// For decoded export JSON/JSONL. Every string value is content in this mode.
    /// Object keys are preserved.
    pub fn redact_json_strings(&self, value: &mut Value) {
        match value {
            Value::String(text) => {
                *text = String::from_utf8_lossy(&self.redact_bytes(text.as_bytes())).into_owned()
            }
            Value::Array(values) => values.iter_mut().for_each(|v| self.redact_json_strings(v)),
            Value::Object(values) => values
                .values_mut()
                .for_each(|v| self.redact_json_strings(v)),
            _ => {}
        }
    }
}

/// Redact every decoded string value in an export JSON/JSONL member.
pub fn redact_json_strings(value: &mut Value) {
    global().redact_json_strings(value);
}

impl Registry {
    fn mark_full(&mut self) {
        self.full = true;
    }
}

const ANCHOR_BYTES: usize = 16;
const SCAN_CHUNK: usize = 16 * 1024;
const HASH_BASE: u64 = 257;
const NONE: u32 = u32::MAX;

// Prefixes have fixed-size storage and lexicographic byte-string ordering.
#[derive(Clone, Copy, Eq, PartialEq)]
struct Anchor {
    bytes: [u8; ANCHOR_BYTES],
    len: u8,
}
impl Anchor {
    fn new(bytes: &[u8]) -> Self {
        let bytes = &bytes[..bytes.len().min(ANCHOR_BYTES)];
        let mut value = Self {
            bytes: [0; ANCHOR_BYTES],
            len: bytes.len() as u8,
        };
        value.bytes[..bytes.len()].copy_from_slice(bytes);
        value
    }
    fn bytes(&self) -> &[u8] {
        &self.bytes[..self.len as usize]
    }
}
impl Ord for Anchor {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.bytes().cmp(other.bytes())
    }
}
impl PartialOrd for Anchor {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}
struct Needle {
    start: u32,
    len: u32,
    next: u32,
}

struct PatternIndex {
    arena: Vec<u8>,
    needles: Vec<Needle>,
    // Hashes select candidates only. Every candidate is byte-verified.
    heads: [HashMap<u64, u32>; ANCHOR_BYTES],
    prefixes: BTreeSet<Anchor>,
    active: Vec<usize>,
    has_uniform: bool,
    // Uniform needles use run lengths, avoiding repeated long memcmp work.
    uniform: [Vec<u32>; 256],
}
impl Default for PatternIndex {
    fn default() -> Self {
        Self {
            arena: vec![],
            needles: vec![],
            heads: std::array::from_fn(|_| HashMap::new()),
            prefixes: BTreeSet::new(),
            active: vec![],
            has_uniform: false,
            uniform: std::array::from_fn(|_| vec![]),
        }
    }
}
#[derive(Default)]
struct Matcher {
    exact: PatternIndex,
    // Derived variants have their own index so original-value deduplication
    // and admission counts remain independent of escaped spellings.
    escaped: Option<PatternIndex>,
    terminal: Option<PatternIndex>,
    max_cr_run: usize,
}

fn hash(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0u64, |value, &byte| {
        value
            .wrapping_mul(HASH_BASE)
            .wrapping_add(u64::from(byte) + 1)
    })
}
fn uniform(bytes: &[u8]) -> Option<u8> {
    bytes
        .first()
        .copied()
        .filter(|byte| bytes.iter().all(|b| b == byte))
}
impl PatternIndex {
    fn contains(&self, bytes: &[u8]) -> bool {
        if let Some(byte) = uniform(bytes) {
            return self.uniform[byte as usize]
                .binary_search(&(bytes.len() as u32))
                .is_ok();
        }
        let anchor = Anchor::new(bytes);
        let mut id = self.heads[anchor.len as usize - 1]
            .get(&hash(anchor.bytes()))
            .copied()
            .unwrap_or(NONE);
        while id != NONE {
            let needle = &self.needles[id as usize];
            if self.value(needle) == bytes {
                return true;
            }
            id = needle.next;
        }
        false
    }
    fn value(&self, needle: &Needle) -> &[u8] {
        &self.arena[needle.start as usize..needle.start as usize + needle.len as usize]
    }
    fn prepare(&mut self, bytes: &[u8]) -> Result<(), RedactionCapacityExceeded> {
        if self.contains(bytes) {
            return Ok(());
        }
        if let Some(byte) = uniform(bytes) {
            return self.uniform[byte as usize]
                .try_reserve(1)
                .map_err(|_| RedactionCapacityExceeded);
        }
        let needed = self
            .arena
            .len()
            .checked_add(bytes.len())
            .ok_or(RedactionCapacityExceeded)?;
        if needed > self.arena.capacity() {
            // Escaped variants can occupy more bytes than the admitted values.
            let capacity = needed
                .max(self.arena.capacity().saturating_mul(2))
                .min(MAX_NEEDLE_BYTES)
                .max(needed);
            self.arena
                .try_reserve_exact(capacity - self.arena.len())
                .map_err(|_| RedactionCapacityExceeded)?;
        }
        self.needles
            .try_reserve(1)
            .map_err(|_| RedactionCapacityExceeded)?;
        self.active
            .try_reserve(1)
            .map_err(|_| RedactionCapacityExceeded)?;
        self.heads[bytes.len().min(ANCHOR_BYTES) - 1]
            .try_reserve(1)
            .map_err(|_| RedactionCapacityExceeded)?;
        Ok(())
    }
    fn insert(&mut self, bytes: &[u8]) {
        if self.contains(bytes) {
            return;
        }
        if let Some(byte) = uniform(bytes) {
            self.has_uniform = true;
            let lengths = &mut self.uniform[byte as usize];
            let index = lengths.binary_search(&(bytes.len() as u32)).unwrap_err();
            lengths.insert(index, bytes.len() as u32);
            return;
        }
        let anchor = Anchor::new(bytes);
        let key = hash(anchor.bytes());
        let bucket = anchor.len as usize - 1;
        let heads = &mut self.heads[bucket];
        if heads.is_empty() {
            self.active.push(bucket);
        }
        let next = heads.get(&key).copied().unwrap_or(NONE);
        heads.insert(key, self.needles.len() as u32);
        self.needles.push(Needle {
            start: self.arena.len() as u32,
            len: bytes.len() as u32,
            next,
        });
        self.arena.extend_from_slice(bytes);
        self.prefixes.insert(anchor);
    }

    #[allow(clippy::too_many_arguments)]
    fn scan(
        &self,
        bytes: &[u8],
        range: std::ops::Range<usize>,
        ends: &mut [usize],
        hold: &mut usize,
        protected: &mut Option<(usize, usize)>,
        run_end: &mut usize,
        include_full: bool,
    ) {
        if self.active.is_empty() && !self.has_uniform {
            return;
        }
        let mut hashes = [0u64; ANCHOR_BYTES];
        let mut powers = [1u64; ANCHOR_BYTES];
        for &bucket in &self.active {
            let heads = &self.heads[bucket];
            let len = bucket + 1;
            if !heads.is_empty() && range.start + len <= bytes.len() {
                hashes[bucket] = hash(&bytes[range.start..range.start + len]);
                powers[bucket] = HASH_BASE.wrapping_pow(bucket as u32);
            }
        }
        for start in range {
            let remaining = bytes.len() - start;
            if bytes[start] == b'[' {
                for marker in [REDACTED, b"[truncated]".as_slice()] {
                    if bytes[start..].starts_with(marker) {
                        *protected = Some((start, start + marker.len()));
                    }
                }
            }
            let mut longest = 0;
            let lengths = &self.uniform[bytes[start] as usize];
            if !lengths.is_empty() {
                if *run_end <= start {
                    *run_end = start
                        + bytes[start..]
                            .iter()
                            .take_while(|&&b| b == bytes[start])
                            .count();
                }
                let run = *run_end - start;
                let count = lengths.partition_point(|&len| len as usize <= run);
                if count > 0 {
                    longest = lengths[count - 1] as usize;
                }
                if *run_end == bytes.len() {
                    let max = *lengths.last().unwrap() as usize;
                    *hold = (*hold).max(run.min(if include_full { max } else { max - 1 }));
                }
            }
            for &bucket in &self.active {
                let heads = &self.heads[bucket];
                let len = bucket + 1;
                if heads.is_empty() || len > remaining {
                    continue;
                }
                let mut id = heads.get(&hashes[bucket]).copied().unwrap_or(NONE);
                while id != NONE {
                    let needle = &self.needles[id as usize];
                    let value = self.value(needle);
                    let compared = value.len().min(remaining);
                    if bytes[start..start + compared] == value[..compared] {
                        if remaining < value.len() || (include_full && remaining == value.len()) {
                            *hold = (*hold).max(remaining);
                        }
                        if remaining >= value.len() {
                            longest = longest.max(value.len());
                        }
                    }
                    id = needle.next;
                }
                if start + len < bytes.len() {
                    hashes[bucket] = hashes[bucket]
                        .wrapping_sub((u64::from(bytes[start]) + 1).wrapping_mul(powers[bucket]))
                        .wrapping_mul(HASH_BASE)
                        .wrapping_add(u64::from(bytes[start + len]) + 1);
                }
            }
            if longest > 0
                && !ends.is_empty()
                && !protected.is_some_and(|(begin, end)| start >= begin && start + longest <= end)
            {
                ends[start] = ends[start].max(start + longest);
            }
        }
        // A tail shorter than a full anchor needs lexicographic prefix lookup.
        for len in 1..ANCHOR_BYTES.min(bytes.len() + 1) {
            let tail = &bytes[bytes.len() - len..];
            let anchor = Anchor::new(tail);
            let candidate = self
                .prefixes
                .range((
                    std::ops::Bound::Excluded(anchor),
                    std::ops::Bound::Unbounded,
                ))
                .next();
            if candidate.is_some_and(|candidate| candidate.bytes().starts_with(tail)) {
                *hold = (*hold).max(len);
            }
            if include_full && self.prefixes.contains(&anchor) {
                *hold = (*hold).max(len);
            }
        }
    }
    #[cfg(test)]
    fn memory_usage(&self) -> usize {
        self.arena.capacity()
            + self.needles.capacity() * std::mem::size_of::<Needle>()
            + self.heads.iter().map(|h| h.capacity() * 17).sum::<usize>()
            + self.prefixes.len() * (std::mem::size_of::<Anchor>() + 4)
            + self.uniform.iter().map(|v| v.capacity() * 4).sum::<usize>()
    }
}

fn retained_ranges(masked: &[u8]) -> Vec<usize> {
    let mut ends = vec![0; masked.len()];
    let mut start = None;
    for (index, flags) in masked.iter().copied().chain(std::iter::once(0)).enumerate() {
        if flags == 0 || flags & MASK_START != 0 {
            if let Some(begin) = start.take() {
                ends[begin] = index;
            }
        }
        if flags != 0 && start.is_none() {
            start = Some(index);
        }
    }
    ends
}
fn apply_ranges(ends: &[usize], masked: &mut [u8]) {
    let mut end = 0;
    for (index, &through) in ends.iter().enumerate() {
        let starts = through > index && index >= end;
        end = end.max(through);
        masked[index] = if index < end {
            MASKED | if starts { MASK_START } else { 0 }
        } else {
            0
        };
    }
}

/// Collapse CR runs immediately before LF, retaining each source byte range.
fn normalized_newlines(bytes: &[u8]) -> (Vec<u8>, Vec<(usize, usize)>) {
    let mut normalized = Vec::with_capacity(bytes.len());
    let mut spans = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let start = index;
        if bytes[index] == b'\r' {
            while index < bytes.len() && bytes[index] == b'\r' {
                index += 1;
            }
            if bytes.get(index) == Some(&b'\n') {
                normalized.push(b'\n');
                spans.push((start, index + 1));
                index += 1;
                continue;
            }
            for raw in start..index {
                normalized.push(b'\r');
                spans.push((raw, raw + 1));
            }
            continue;
        }
        normalized.push(bytes[index]);
        spans.push((index, index + 1));
        index += 1;
    }
    (normalized, spans)
}

fn render(bytes: &[u8], masked: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut in_mask = false;
    for (byte, mask) in bytes.iter().zip(masked) {
        if *mask != 0 {
            if !in_mask || mask & MASK_START != 0 {
                out.extend_from_slice(REDACTED);
            }
        } else {
            out.push(*byte);
        }
        in_mask = *mask != 0;
    }
    out
}

/// Separate each incarnation and output stream, even when an agent id is reused.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct StreamKey {
    pub agent_id: String,
    pub spawn_incarnation_id: String,
    pub stream: String,
}

impl StreamKey {
    pub fn new(
        agent_id: impl Into<String>,
        spawn_incarnation_id: impl Into<String>,
        stream: impl Into<String>,
    ) -> Self {
        Self {
            agent_id: agent_id.into(),
            spawn_incarnation_id: spawn_incarnation_id.into(),
            stream: stream.into(),
        }
    }
}

#[derive(Default)]
struct StreamState {
    pending: Vec<u8>,
    masked: Vec<u8>,
    // A timed flush publishes this prefix as a mask but retains matching bytes.
    emitted: usize,
    held_since: Option<Instant>,
}

/// The caller drives flush_due from a timer/select arm, including during silence.
/// remove/remove_agent discard state on replacement or teardown. finish masks the
/// last partial match and removes the state, for finite exports and stream EOF.
pub struct StreamRedactor {
    redactor: Redactor,
    streams: HashMap<StreamKey, StreamState>,
}

impl Default for StreamRedactor {
    fn default() -> Self {
        Self::with_redactor(global().clone())
    }
}

impl std::fmt::Debug for StreamRedactor {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StreamRedactor")
            .field("stream_count", &self.streams.len())
            .finish()
    }
}

impl StreamRedactor {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_redactor(redactor: Redactor) -> Self {
        Self {
            redactor,
            streams: HashMap::new(),
        }
    }

    pub fn push(&mut self, key: &StreamKey, bytes: &[u8], now: Instant) -> Vec<u8> {
        let state = self.streams.entry(key.clone()).or_default();
        state.pending.extend_from_slice(bytes);
        state.masked.resize(state.pending.len(), 0);
        let hold = self.redactor.mark(&state.pending, &mut state.masked);
        let matcher = self.redactor.matcher();
        let matcher = &matcher.matcher;
        let safe = state.pending.len() - hold;
        let mut out = if safe > state.emitted {
            render(
                &state.pending[state.emitted..safe],
                &state.masked[state.emitted..safe],
            )
        } else {
            Vec::new()
        };
        state.pending.drain(..safe);
        state.masked.drain(..safe);
        state.emitted = state.emitted.saturating_sub(safe);
        // Mask and compact long CR runs while retaining matching context.
        // Keep more CRs than any literal needle requires, so suffix matches survive.
        if matcher.terminal.is_some() && state.pending.len() > 64 * 1024 {
            let keep = matcher.max_cr_run.saturating_add(1);
            let mut run = 0;
            let mut compact = Vec::with_capacity(state.pending.len());
            for &byte in &state.pending {
                run = if byte == b'\r' { run + 1 } else { 0 };
                if run <= keep {
                    compact.push(byte);
                }
            }
            if compact.len() < state.pending.len() {
                if state.pending.len() > state.emitted {
                    out.extend_from_slice(REDACTED);
                }
                state.pending = compact;
                state.masked = vec![MASKED; state.pending.len()];
                state.masked[0] |= MASK_START;
                state.emitted = state.pending.len();
            }
        }
        if state.pending.len() > state.emitted {
            state.held_since.get_or_insert(now);
        } else {
            state.held_since = None;
        }
        out
    }

    pub fn next_deadline(&self) -> Option<Instant> {
        self.streams
            .values()
            .filter_map(|s| s.held_since.map(|at| at + MASKED_FLUSH_DELAY))
            .min()
    }

    pub fn flush_due(&mut self, now: Instant) -> Vec<(StreamKey, Vec<u8>)> {
        self.streams
            .iter_mut()
            .filter_map(|(key, state)| {
                let since = state.held_since?;
                if now.saturating_duration_since(since) < MASKED_FLUSH_DELAY {
                    return None;
                }
                state.masked.fill(MASKED);
                state.masked[0] = MASKED | MASK_START;
                state.emitted = state.pending.len();
                state.held_since = None;
                Some((key.clone(), REDACTED.to_vec()))
            })
            .collect()
    }

    pub fn finish(&mut self, key: &StreamKey) -> Vec<u8> {
        self.streams
            .remove(key)
            .filter(|s| s.pending.len() > s.emitted)
            .map(|_| REDACTED.to_vec())
            .unwrap_or_default()
    }

    pub fn remove(&mut self, key: &StreamKey) {
        self.streams.remove(key);
    }

    pub fn remove_agent(&mut self, agent_id: &str) {
        self.streams.retain(|key, _| key.agent_id != agent_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::redaction_policy::{encoded_bytes, text_at, SHORT_TEXT, TRUNCATED};
    use serde_json::json;

    fn redactor(needles: &[&[u8]]) -> Redactor {
        let r = Redactor::default().with_min_secret_bytes(1);
        for needle in needles {
            r.register(needle).unwrap();
        }
        r
    }

    #[test]
    fn redaction_debug_variants_preserve_admission_accounting() {
        let secret = b"first\nlast";
        let escaped = b"first\\nlast";
        let r = Redactor::with_capacity(2, secret.len() + escaped.len());
        r.register(secret).unwrap();
        assert_eq!(
            r.size(),
            RegistrySize {
                needles: 1,
                bytes: secret.len(),
                full: false
            }
        );
        assert_eq!(r.redact_bytes(escaped), REDACTED);
        r.register(secret).unwrap();
        r.register(escaped).unwrap();
        assert_eq!(
            r.size(),
            RegistrySize {
                needles: 2,
                bytes: secret.len() + escaped.len(),
                full: true
            }
        );
        // An escaped spelling is still a distinct value when admitted directly.
        let r = Redactor::with_capacity(1, secret.len());
        r.register(secret).unwrap();
        r.register(secret).unwrap();
        assert_eq!(r.register(escaped), Err(RedactionCapacityExceeded));
        assert_eq!(r.redact_bytes(escaped), REDACTED);
        assert_eq!(
            r.size(),
            RegistrySize {
                needles: 1,
                bytes: secret.len(),
                full: true
            }
        );
    }

    #[test]
    fn redaction_debug_variants_match_strings_nested_values_and_stream_splits() {
        for secret in [
            "first\nlast",
            "quote\"secret",
            "back\\slash",
            "tab\tsecret",
            "nul\0secret",
            "ctrl\u{1b}secret",
            "apostrophe'\nsecret",
            "unicode\u{200b}secret",
            "plain-secret",
            "apostrophe'only",
            "café",
        ] {
            let r = Redactor::default().with_min_secret_bytes(1);
            r.register(secret.as_bytes()).unwrap();
            let escaped = format!("{secret:?}");
            let nested = format!("{:?}", Some(vec![secret]));
            assert_eq!(r.redact_bytes(escaped.as_bytes()), b"\"[redacted]\"");
            assert_eq!(r.redact_bytes(nested.as_bytes()), b"Some([\"[redacted]\"])");
            assert_eq!(r.size().needles, 1);
            assert_eq!(r.size().bytes, secret.len());
            assert_eq!(
                r.matcher().matcher.escaped.is_some(),
                &escaped.as_bytes()[1..escaped.len() - 1] != secret.as_bytes()
            );
            for split in 0..=nested.len() {
                let mut stream = StreamRedactor::with_redactor(r.clone());
                let key = StreamKey::new("agent", "incarnation", "debug");
                let mut output = stream.push(&key, &nested.as_bytes()[..split], Instant::now());
                output.extend(stream.push(&key, &nested.as_bytes()[split..], Instant::now()));
                output.extend(stream.finish(&key));
                let output = String::from_utf8(output).unwrap();
                assert!(output.contains("[redacted]"), "{secret:?}, split {split}");
                // Streaming can emit a marker for each masked chunk.
                assert_eq!(
                    output.replace("[redacted]", ""),
                    "Some([\"\"])",
                    "{secret:?}, split {split}"
                );
            }
        }
    }

    #[test]
    fn redaction_capacity_warning_releases_write_lock_and_logs_once() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tracing_subscriber::prelude::*;
        struct Probe(Redactor, Arc<AtomicUsize>);
        impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for Probe {
            fn on_event(
                &self,
                _: &tracing::Event<'_>,
                _: tracing_subscriber::layer::Context<'_, S>,
            ) {
                assert!(
                    self.0.registry.try_read().is_ok(),
                    "logging holds the registry write lock"
                );
                self.1.fetch_add(1, Ordering::Relaxed);
            }
        }
        let registry = Redactor::with_capacity(1, 100);
        let events = Arc::new(AtomicUsize::new(0));
        let subscriber =
            tracing_subscriber::registry().with(Probe(registry.clone(), events.clone()));
        tracing::subscriber::with_default(subscriber, || {
            // Parallel tests hit the same warn callsite with no subscriber; a
            // registration racing this scoped dispatcher caches `never`.
            tracing::callsite::rebuild_interest_cache();
            registry.register(b"capacity-entry").unwrap();
            assert!(registry.register(b"capacity-overflow").is_err());
            registry.register(b"capacity-entry").unwrap();
        });
        assert_eq!(events.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn redaction_ignores_values_shorter_than_the_minimum() {
        let r = Redactor::default();
        let short = b"ERRORS!";
        assert_eq!(short.len(), MIN_SECRET_BYTES - 1);
        r.register(short).unwrap();
        assert_eq!(r.size(), RegistrySize::default());
        assert_eq!(r.redact_bytes(b"ERROR ERRORS!"), b"ERROR ERRORS!");
        r.register(b"ERRORS!!").unwrap();
        assert_eq!(
            r.size(),
            RegistrySize {
                needles: 1,
                bytes: MIN_SECRET_BYTES,
                full: false
            }
        );
        assert_eq!(r.redact_bytes(b"ERROR ERRORS!!"), b"ERROR [redacted]");
    }

    #[test]
    fn redaction_capacity_duplicates_empty_and_failed_registration_preserve_matcher() {
        let r = Redactor::with_capacity(2, 8).with_min_secret_bytes(1);
        r.register(b"one").unwrap();
        r.register(b"two").unwrap();
        let memory = r.matcher().matcher.exact.memory_usage();
        assert_eq!(r.register(b"three"), Err(RedactionCapacityExceeded));
        r.register(b"one").unwrap();
        r.register(b"").unwrap();
        assert_eq!(memory, r.matcher().matcher.exact.memory_usage());
        assert_eq!(
            r.size(),
            RegistrySize {
                needles: 2,
                bytes: 6,
                full: true
            }
        );
        assert_eq!(
            r.redact_bytes(b"one two three"),
            b"[redacted] [redacted] three"
        );

        let r = Redactor::with_capacity(10, 3).with_min_secret_bytes(1);
        r.register(b"one").unwrap();
        assert_eq!(r.register(b"x"), Err(RedactionCapacityExceeded));
        assert_eq!(
            r.size(),
            RegistrySize {
                needles: 1,
                bytes: 3,
                full: true
            }
        );
        r.register(b"one").unwrap();
    }

    #[test]
    fn redaction_concurrent_capacity_checks_are_atomic() {
        let r = Redactor::with_capacity(10, 30).with_min_secret_bytes(1);
        std::thread::scope(|scope| {
            for index in 0..50 {
                let r = r.clone();
                scope.spawn(move || {
                    let _ = r.register(format!("{index:03}").as_bytes());
                });
            }
        });
        assert_eq!(
            r.size(),
            RegistrySize {
                needles: 10,
                bytes: 30,
                full: true
            }
        );
        for index in 0..50 {
            let needle = format!("{index:03}");
            if r.matcher().matcher.exact.contains(needle.as_bytes()) {
                assert_eq!(r.redact_bytes(needle.as_bytes()), REDACTED);
            }
        }
    }

    #[test]
    #[ignore]
    fn redaction_capacity_matcher_measurement() {
        let r = Redactor::default();
        let mut state = 0x123456789abcdef0u64;
        let start = Instant::now();
        let mut max_insert = Duration::ZERO;
        let mut example = vec![];
        for index in 0..MAX_NEEDLES {
            let mut needle = format!("token-{index:08x}-").into_bytes();
            while needle.len() < MAX_NEEDLE_BYTES / MAX_NEEDLES {
                state ^= state << 13;
                state ^= state >> 7;
                state ^= state << 17;
                needle.push(b'a' + (state % 26) as u8);
            }
            let insert = Instant::now();
            r.register(&needle).unwrap();
            max_insert = max_insert.max(insert.elapsed());
            example = needle;
        }
        let memory = r.matcher().matcher.exact.memory_usage();
        let elapsed = start.elapsed();
        assert_eq!(r.redact_bytes(&example), REDACTED);
        let input = b"ordinary runtime output without credential data. ".repeat(22000);
        let scan = Instant::now();
        for _ in 0..4 {
            assert_eq!(r.redact_bytes(&input), input);
        }
        let scan_elapsed = scan.elapsed();
        eprintln!("redaction measurement: needles={}, needle_bytes={}, estimated_index_bytes={}, insert_all_ms={}, max_insert_us={}, scan_mib_s={:.2}", r.size().needles, r.size().bytes, memory, elapsed.as_millis(), max_insert.as_micros(), (input.len()*4) as f64 / 1048576.0 / scan_elapsed.as_secs_f64());
        let stream_start = Instant::now();
        for round in 0..4 {
            let mut stream = StreamRedactor::with_redactor(r.clone());
            let key = StreamKey::new("measure", format!("{round}"), "output");
            let mut out = vec![];
            for chunk in input.chunks(16 * 1024) {
                out.extend(stream.push(&key, chunk, Instant::now()));
            }
            out.extend(stream.finish(&key));
            assert_eq!(out, input);
        }
        eprintln!(
            "redaction 16KiB stream scan_mib_s={:.2}",
            (input.len() * 4) as f64 / 1048576.0 / stream_start.elapsed().as_secs_f64()
        );
        let repeated = redactor(&[&vec![b'a'; 65536]]);
        let start = Instant::now();
        assert_eq!(repeated.redact_bytes(&vec![b'a'; 131072]), REDACTED);
        eprintln!(
            "redaction repeated-byte 128KiB scan_us={}",
            start.elapsed().as_micros()
        );
    }

    #[test]
    fn redaction_anchor_candidates_and_scan_boundaries_preserve_exact_bytes() {
        let prefix = "0123456789abcdef";
        let first = format!("{prefix}-first-secret-value");
        let second = format!("{prefix}-second-secret-value");
        let r = redactor(&[first.as_bytes(), second.as_bytes(), b"xyz"]);
        assert_eq!(
            r.redact_bytes(format!("{first} {second} {prefix}-absent").as_bytes()),
            format!("[redacted] [redacted] {prefix}-absent").as_bytes()
        );
        let mut input = vec![b'!'; SCAN_CHUNK - 8];
        input.extend_from_slice(first.as_bytes());
        input.extend_from_slice(b" suffix");
        let mut expected = vec![b'!'; SCAN_CHUNK - 8];
        expected.extend_from_slice(b"[redacted] suffix");
        assert_eq!(r.redact_bytes(&input), expected);
        for split in 0..first.len() {
            let mut stream = StreamRedactor::with_redactor(r.clone());
            let key = stream_key();
            let now = Instant::now();
            let mut out = stream.push(&key, &first.as_bytes()[..split], now);
            r.register(b"unrelated-new-credential").unwrap();
            out.extend(stream.push(&key, &first.as_bytes()[split..], now));
            out.extend(stream.finish(&key));
            assert_eq!(collapse_masks(&out), REDACTED);
        }
    }

    #[test]
    fn redaction_long_newline_anchor_stream_matches_every_boundary() {
        let secret = b"long-prefix-credential-first-line\nsecond-line-credential-end";
        let r = redactor(&[secret]);
        let terminal = String::from_utf8(secret.to_vec())
            .unwrap()
            .replace('\n', "\r\r\n");
        let input = format!("before.{terminal}.after!");
        for split in 0..input.len() {
            let mut stream = StreamRedactor::with_redactor(r.clone());
            let key = stream_key();
            let now = Instant::now();
            let mut out = stream.push(&key, &input.as_bytes()[..split], now);
            for (_, bytes) in stream.flush_due(now + MASKED_FLUSH_DELAY) {
                out.extend(bytes);
            }
            out.extend(stream.push(&key, &input.as_bytes()[split..], now));
            out.extend(stream.finish(&key));
            assert_eq!(
                collapse_masks(&out),
                b"before.[redacted].after!",
                "split={split}"
            );
        }
    }

    #[test]
    fn redaction_preserves_generated_markers_on_repeated_outbound_passes() {
        let r = redactor(&[b"e", b"a"]);
        let first = r.redact_bytes(b"secret-data");
        assert_eq!(r.redact_bytes(&first), first);
    }

    #[test]
    fn redaction_empty_duplicate_short_binary_and_overlapping_values() {
        let r = redactor(&[b"", b"ab", b"bc", b"ab", b"x", &[0xff, 0x00]]);
        assert_eq!(
            r.redact_bytes(b"zabcxx!\xff\x00"),
            b"z[redacted][redacted][redacted]![redacted]"
        );
        assert_eq!(r.registry.read().unwrap().count, 4);
        assert_eq!(Redactor::default().redact_bytes(b"untouched"), b"untouched");
        assert_eq!(redactor(&[b""]).redact_bytes(b""), b"");
        assert_eq!(redactor(&[b""]).redact_bytes(b"abc"), b"abc");
    }

    #[test]
    fn redaction_decoded_json_handles_multiline_quotes_backslashes_and_unicode() {
        let secret = "短い\n\"\\秘密";
        let r = redactor(&[secret.as_bytes()]);
        let mut content =
            json!({"key": [format!("before{secret}after"), {"nested": secret}], secret: "value"});
        r.redact_json_strings(&mut content);
        assert_eq!(content["key"][0], "before[redacted]after");
        assert_eq!(content["key"][1]["nested"], "[redacted]");
        assert_eq!(content[secret], "value");
        let encoded = serde_json::to_string(&content["key"]).unwrap();
        assert!(!encoded.contains("秘密"));
    }

    #[test]
    fn redaction_multiline_values_match_plain_lf_and_terminal_cr_runs() {
        for secret in [
            "first\nsecond",
            "\nfirst\n",
            "first\r\nsecond",
            "短い\n\"\\秘密",
        ] {
            let r = redactor(&[secret.as_bytes()]);
            let normalized = secret.replace("\r\n", "\n");
            for cr_count in [0, 1, 2, 7, 100] {
                let terminal = normalized.replace('\n', &format!("{}\n", "\r".repeat(cr_count)));
                let input = format!("before.{terminal}.after!");
                assert_eq!(
                    r.redact_bytes(input.as_bytes()),
                    b"before.[redacted].after!"
                );
                assert_eq!(
                    r.redact_bytes(b"safe\r\r\nunrelated"),
                    b"safe\r\r\nunrelated"
                );
            }
        }
    }

    #[test]
    fn redaction_multiline_stream_catches_every_terminal_boundary() {
        for secret in [
            "first\nsecond",
            "\nfirst\n",
            "first\r\nsecond",
            "first\nsecond\nthird",
        ] {
            let r = redactor(&[secret.as_bytes()]);
            let normalized = secret.replace("\r\n", "\n");
            for cr_count in [0, 1, 2, 7] {
                let terminal = normalized.replace('\n', &format!("{}\n", "\r".repeat(cr_count)));
                let input = format!("before.{terminal}.after!");
                for split in 0..=input.len() {
                    let mut stream = StreamRedactor::with_redactor(r.clone());
                    let key = stream_key();
                    let now = Instant::now();
                    let mut out = stream.push(&key, &input.as_bytes()[..split], now);
                    out.extend(stream.push(&key, &input.as_bytes()[split..], now));
                    out.extend(stream.finish(&key));
                    assert_eq!(
                        collapse_masks(&out),
                        b"before.[redacted].after!",
                        "secret={secret:?}, cr_count={cr_count}, split={split}"
                    );
                }
                let mut stream = StreamRedactor::with_redactor(r.clone());
                let key = stream_key();
                let now = Instant::now();
                let mut out = Vec::new();
                for byte in input.bytes() {
                    out.extend(stream.push(&key, &[byte], now));
                }
                out.extend(stream.finish(&key));
                assert_eq!(collapse_masks(&out), b"before.[redacted].after!");
            }
        }
    }

    #[test]
    fn redaction_multiline_stream_retains_terminal_context_after_flush_and_compaction() {
        let r = redactor(&[b"first\nsecond", b"literal\r\r\rtoken"]);
        let mut stream = StreamRedactor::with_redactor(r);
        let key = stream_key();
        let now = Instant::now();
        let mut out = stream.push(&key, b"before.first\r", now);
        for (_, bytes) in stream.flush_due(now + MASKED_FLUSH_DELAY) {
            out.extend(bytes);
        }
        out.extend(stream.push(&key, &vec![b'\r'; 100_000], now));
        assert!(stream.streams[&key].pending.len() < 100);
        out.extend(stream.push(&key, b"\nsecond.after!", now));
        out.extend(stream.finish(&key));
        assert_eq!(collapse_masks(&out), b"before.[redacted].after!");
    }

    #[test]
    fn redaction_multiline_registration_updates_existing_streams() {
        let r = Redactor::default();
        let mut stream = StreamRedactor::with_redactor(r.clone());
        let key = stream_key();
        let now = Instant::now();
        assert_eq!(stream.push(&key, b"before.", now), b"before.");
        // Opened and refreshed credentials register through the same registry.
        r.register(b"refreshed\ntoken").unwrap();
        assert!(stream.push(&key, b"refreshed\r", now).is_empty());
        let mut out = stream.push(&key, b"\r\ntoken.after!", now);
        out.extend(stream.finish(&key));
        assert_eq!(collapse_masks(&out), b"[redacted].after!");
    }

    #[test]
    fn redaction_long_repeated_needles_are_linear_and_cover_overlaps() {
        let secret = vec![b'a'; 65_536];
        let r = redactor(&[&secret]);
        assert_eq!(r.redact_bytes(&vec![b'a'; 131_072]), REDACTED);
    }

    #[test]
    fn redaction_matcher_matches_a_naive_union() {
        let needles: Vec<Vec<u8>> = ["aab", "aba", "bac", "ba", "cc", "abcab"]
            .iter()
            .map(|s| s.as_bytes().to_vec())
            .collect();
        let refs: Vec<_> = needles.iter().map(Vec::as_slice).collect();
        let r = redactor(&refs);
        for code in 0..3usize.pow(8) {
            let mut n = code;
            let bytes: Vec<_> = (0..8)
                .map(|_| {
                    let b = b'a' + (n % 3) as u8;
                    n /= 3;
                    b
                })
                .collect();
            let mut ranges = vec![];
            for needle in &needles {
                for i in 0..=bytes.len() - needle.len() {
                    if bytes[i..].starts_with(needle) {
                        ranges.push((i, i + needle.len()));
                    }
                }
            }
            ranges.sort_unstable();
            let mut merged: Vec<(usize, usize)> = vec![];
            for (start, end) in ranges {
                if let Some(last) = merged.last_mut().filter(|last| last.1 > start) {
                    last.1 = last.1.max(end);
                } else {
                    merged.push((start, end));
                }
            }
            let mut expected = vec![];
            let mut previous = 0;
            for (start, end) in merged {
                expected.extend_from_slice(&bytes[previous..start]);
                expected.extend_from_slice(REDACTED);
                previous = end;
            }
            expected.extend_from_slice(&bytes[previous..]);
            assert_eq!(r.redact_bytes(&bytes), expected, "{bytes:?}");
        }
    }

    fn stream_key() -> StreamKey {
        StreamKey::new("agent-1", "incarnation-1", "pty")
    }

    #[test]
    fn redaction_stream_catches_every_boundary_including_overlapping_values() {
        let r = redactor(&[b"secret-token", b"abc", b"cde"]);
        let input = b"before secret-token abcde after!";
        let expected = b"before [redacted] [redacted] after!";
        for split in 0..=input.len() {
            let mut stream = StreamRedactor::with_redactor(r.clone());
            let key = stream_key();
            let now = Instant::now();
            let mut output = stream.push(&key, &input[..split], now);
            output.extend(stream.push(&key, &input[split..], now));
            output.extend(stream.finish(&key));
            // A match can emit multiple adjacent masks across output chunks.
            assert_eq!(collapse_masks(&output), expected, "split={split}");
        }
    }

    fn collapse_masks(bytes: &[u8]) -> Vec<u8> {
        let mut value = String::from_utf8(bytes.to_vec()).unwrap();
        while value.contains("[redacted][redacted]") {
            value = value.replace("[redacted][redacted]", "[redacted]");
        }
        value.into_bytes()
    }

    #[test]
    fn redaction_stream_masks_partial_prefix_after_100ms_and_masks_its_completion() {
        let mut stream = StreamRedactor::with_redactor(redactor(&[b"secret-token"]));
        let key = stream_key();
        let now = Instant::now();
        assert_eq!(stream.push(&key, b"before secr", now), b"before ");
        assert_eq!(stream.next_deadline(), Some(now + MASKED_FLUSH_DELAY));
        assert!(stream.flush_due(now + Duration::from_millis(99)).is_empty());
        assert_eq!(
            stream.flush_due(now + MASKED_FLUSH_DELAY),
            vec![(key.clone(), REDACTED.to_vec())]
        );
        assert_eq!(stream.next_deadline(), None);
        assert!(stream.flush_due(now + Duration::from_secs(1)).is_empty());
        assert_eq!(
            stream.push(&key, b"et-token after", now + Duration::from_secs(1)),
            b"[redacted] after"
        );
        assert!(stream.finish(&key).is_empty());
    }

    #[test]
    fn redaction_stream_repeated_timed_flushes_keep_continuation_matching() {
        let mut stream = StreamRedactor::with_redactor(redactor(&[b"abcdef"]));
        let key = stream_key();
        let now = Instant::now();
        let mut out = Vec::new();
        for (i, chunk) in [b"ab".as_slice(), b"cd", b"ef"].into_iter().enumerate() {
            let at = now + Duration::from_millis(i as u64 * 200);
            out.extend(stream.push(&key, chunk, at));
            for (_, bytes) in stream.flush_due(at + MASKED_FLUSH_DELAY) {
                out.extend(bytes);
            }
        }
        out.extend(stream.finish(&key));
        assert_eq!(collapse_masks(&out), REDACTED);
    }

    #[test]
    fn redaction_stream_does_not_reset_flush_deadline_on_more_partial_bytes() {
        let mut stream = StreamRedactor::with_redactor(redactor(&[b"abcdef"]));
        let key = stream_key();
        let now = Instant::now();
        assert!(stream.push(&key, b"a", now).is_empty());
        assert!(stream
            .push(&key, b"b", now + Duration::from_millis(90))
            .is_empty());
        assert_eq!(
            stream.flush_due(now + MASKED_FLUSH_DELAY),
            vec![(key, REDACTED.to_vec())]
        );
    }

    #[test]
    fn redaction_stream_flush_then_divergence_only_emits_new_plain_bytes() {
        let mut stream = StreamRedactor::with_redactor(redactor(&[b"secret"]));
        let key = stream_key();
        let now = Instant::now();
        assert!(stream.push(&key, b"secr", now).is_empty());
        assert_eq!(stream.flush_due(now + MASKED_FLUSH_DELAY).len(), 1);
        assert_eq!(stream.push(&key, b"X!", now), b"X!");
        assert!(stream.finish(&key).is_empty());
    }

    #[test]
    fn redaction_stream_finishes_masks_and_separates_execution_and_stream_identity() {
        let mut stream = StreamRedactor::with_redactor(redactor(&[b"secret"]));
        let key = stream_key();
        let next = StreamKey::new("agent-1", "incarnation-2", "pty");
        let other_stream = StreamKey::new("agent-1", "incarnation-1", "response");
        let now = Instant::now();
        assert!(stream.push(&key, b"secr", now).is_empty());
        assert_eq!(stream.push(&next, b"et!", now), b"et!");
        assert_eq!(stream.push(&other_stream, b"et!", now), b"et!");
        assert_eq!(stream.finish(&key), REDACTED);
        assert!(stream.finish(&key).is_empty());
        assert!(stream.push(&key, b"s", now).is_empty());
        stream.remove(&key);
        assert!(stream.finish(&key).is_empty());
        stream.remove_agent("agent-1");
        assert!(stream.streams.is_empty());
    }

    #[test]
    fn redaction_stream_observes_new_registrations() {
        let r = Redactor::default();
        let mut stream = StreamRedactor::with_redactor(r.clone());
        r.register(b"new-secret").unwrap();
        let key = stream_key();
        assert_eq!(stream.push(&key, b"new-secret", Instant::now()), REDACTED);
        assert!(stream.finish(&key).is_empty());
    }

    #[test]
    fn redaction_one_character_matches_expand_before_frame_chunking() {
        use base64::Engine;
        let r = redactor(&[b"0"]);
        let redacted = r.redact_bytes(&vec![b'0'; 4096]);
        assert_eq!(redacted.len(), 4096 * REDACTED.len());
        let frames: Vec<_> = redacted
            .chunks(12_000)
            .map(|chunk| base64::engine::general_purpose::STANDARD.encode(chunk))
            .collect();
        assert!(frames.len() > 1);
        assert!(frames.iter().all(|frame| frame.len() <= 16_000));
    }

    #[test]
    fn redaction_stream_bytewise_chunks_preserve_visible_content() {
        let mut stream =
            StreamRedactor::with_redactor(redactor(&[b"abc", b"cde", b"bcd", b"secret-token"]));
        let key = stream_key();
        let mut out = vec![];
        for byte in b"!abcde secret-token?" {
            out.extend(stream.push(&key, &[*byte], Instant::now()));
        }
        out.extend(stream.finish(&key));
        assert_eq!(collapse_masks(&out), b"![redacted] [redacted]?");
    }

    #[test]
    fn redaction_debug_omits_material() {
        let r = redactor(&[b"secret-token"]);
        let mut stream = StreamRedactor::with_redactor(r.clone());
        stream.push(&stream_key(), b"secret-", Instant::now());
        assert_eq!(format!("{r:?}"), "Redactor { .. }");
        assert_eq!(format!("{stream:?}"), "StreamRedactor { stream_count: 1 }");
    }

    #[test]
    fn redaction_ack_rewrites_only_declared_content() {
        let r = redactor(&[b"x", b"0"]);
        let original = json!({"v":17,"kind":"commandAck","commandId":"x0", "accepted":true,
            "error":"x0", "result": {"status":"ok", "head":"0000000", "provider":"x", "worktree":"replacementOwned",
                "content":"x", "commits":[{"sha":"0000000","message":"x0","key":"x0"}],
                "models":{"entries":[{"id":"x0","label":"x0","version":"0","efforts":["x"]}]},
                "files":[{"path":"x0","kind":"modified","diff":"x0"}]}});
        let mut value = original.clone();
        r.redact_content_json(&mut value);
        assert_eq!(value["commandId"], original["commandId"]);
        assert_eq!(value["kind"], original["kind"]);
        assert_eq!(value["error"], "[redacted][redacted]");
        for path in [
            "/result/status",
            "/result/head",
            "/result/provider",
            "/result/worktree",
            "/result/content",
            "/result/files/0/diff",
            "/result/commits/0/sha",
            "/result/commits/0/key",
            "/result/models/entries/0/id",
            "/result/models/entries/0/version",
            "/result/models/entries/0/efforts",
            "/result/files/0/path",
            "/result/files/0/kind",
        ] {
            assert_eq!(value.pointer(path), original.pointer(path), "{path}");
        }
        for path in [
            "/error",
            "/result/commits/0/message",
            "/result/models/entries/0/label",
        ] {
            assert!(
                value
                    .pointer(path)
                    .unwrap()
                    .as_str()
                    .unwrap()
                    .bytes()
                    .all(|b| !b"x0".contains(&b)),
                "{path}"
            );
        }
        serde_json::from_value::<crate::wire::CommandAckMessage>(value).unwrap();
    }

    #[test]
    fn redaction_artifact_decodes_before_matching_and_bounds_encoded_expansion() {
        use base64::Engine;
        let r = redactor(&[b"sentinel\n\""]);
        let mut value = json!({"type":"AgentArtifact", "agentId":"1", "presentId":"p1", "filename":"file.txt",
            "title":"sentinel\n\"", "contents":base64::engine::general_purpose::STANDARD.encode(b"before sentinel\n\" after"),
            "mimeType":"text/plain"});
        r.redact_content_json(&mut value);
        assert_eq!(value["title"], "[redacted]");
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(value["contents"].as_str().unwrap())
            .unwrap();
        assert_eq!(decoded, b"before [redacted] after");
        serde_json::from_value::<crate::wire::WireSignal>(value).unwrap();

        let mut value = json!({"data":base64::engine::general_purpose::STANDARD.encode([b'0';64])});
        encoded_bytes(&redactor(&[b"0"]), &mut value, "/data", Some(64));
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(value["data"].as_str().unwrap())
            .unwrap();
        assert!(decoded.len() <= 64);
        assert!(decoded.ends_with(TRUNCATED.as_bytes()));
    }

    #[test]
    fn redaction_content_truncation_is_utf8_safe_and_schema_bounded() {
        let r = redactor(&[b"0"]);
        let mut value = json!({"kind":"commandAck", "error":"0".repeat(SHORT_TEXT)});
        r.redact_content_json(&mut value);
        let text = value["error"].as_str().unwrap();
        assert!(text.len() <= SHORT_TEXT);
        assert!(text.ends_with(TRUNCATED));
        let mut value = json!({"field":"界".repeat(100)});
        text_at(&r, &mut value, "/field", 64);
        let text = value["field"].as_str().unwrap();
        assert!(text.len() <= 64);
        assert!(text.ends_with(TRUNCATED));
    }

    #[test]
    fn redaction_signals_keep_structural_values_with_one_character_needles() {
        let fixtures: Vec<Value> =
            serde_json::from_str(include_str!("../tests/fixtures/protocol_signals.json")).unwrap();
        for fixture in fixtures {
            let mut needles = vec![];
            collect_strings(&fixture, &mut needles);
            let r = Redactor::default().with_min_secret_bytes(1);
            for needle in needles {
                for ch in needle.chars() {
                    r.register(ch.to_string().as_bytes()).unwrap();
                }
            }
            let mut value = fixture.clone();
            r.redact_content_json(&mut value);
            let envelope: crate::wire::SignalEnvelope =
                serde_json::from_value(value.clone()).unwrap();
            crate::wire::validate_signal_envelope(&envelope).unwrap();
            for key in [
                "type",
                "agentId",
                "spawnIncarnationId",
                "streamEpoch",
                "stateSequence",
                "snapshotDigest",
                "exitReason",
                "adapterType",
            ] {
                assert_eq!(
                    value["signal"].get(key),
                    fixture["signal"].get(key),
                    "{key}"
                );
            }
            if matches!(
                fixture["signal"]["type"].as_str(),
                Some("Handshake" | "ActiveAgents")
            ) {
                assert_eq!(value, fixture);
            }
        }
    }

    fn collect_strings(value: &Value, strings: &mut Vec<String>) {
        match value {
            Value::String(s) => strings.push(s.clone()),
            Value::Array(items) => items.iter().for_each(|v| collect_strings(v, strings)),
            Value::Object(items) => items.values().for_each(|v| collect_strings(v, strings)),
            _ => {}
        }
    }
}
