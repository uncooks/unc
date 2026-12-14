//! Periodic host/container pressure observations, independent of the socket loop.
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tokio::sync::watch;

const SAMPLE_INTERVAL: Duration = Duration::from_secs(30);
const UNAVAILABLE: u64 = u64::MAX;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Snapshot {
    mem_used: u64,
    mem_available: u64,
    disk_used: u64,
    disk_available: u64,
}
impl Default for Snapshot {
    fn default() -> Self {
        Self {
            mem_used: UNAVAILABLE,
            mem_available: UNAVAILABLE,
            disk_used: UNAVAILABLE,
            disk_available: UNAVAILABLE,
        }
    }
}
impl Snapshot {
    fn payload(self, redaction: crate::redaction::RegistrySize) -> [u8; 42] {
        let mut out = [0; 42];
        out[0] = 2;
        for (slot, value) in out[1..33].as_chunks_mut::<8>().0.iter_mut().zip([
            self.mem_used,
            self.mem_available,
            self.disk_used,
            self.disk_available,
        ]) {
            slot.copy_from_slice(&value.to_be_bytes());
        }
        out[33..37].copy_from_slice(&(redaction.needles as u32).to_be_bytes());
        out[37..41].copy_from_slice(&(redaction.bytes as u32).to_be_bytes());
        out[41] = u8::from(redaction.full);
        out
    }
}

pub(super) struct Resources {
    snapshot: RwLock<Snapshot>,
    stop: watch::Sender<bool>,
}
impl Default for Resources {
    fn default() -> Self {
        Self {
            snapshot: RwLock::new(Snapshot::default()),
            stop: watch::channel(false).0,
        }
    }
}
impl Resources {
    pub(super) fn payload(&self) -> [u8; 42] {
        self.snapshot
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .payload(crate::redaction::size())
    }
    pub(super) fn stop(&self) {
        self.stop.send_replace(true);
    }
    pub(super) fn start(self: &Arc<Self>, repos_dir: Option<PathBuf>) -> SamplerTask {
        let resources = self.clone();
        let mut stop = self.stop.subscribe();
        SamplerTask(tokio::spawn(async move {
            let mut timer = tokio::time::interval(SAMPLE_INTERVAL);
            timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            while !*stop.borrow() {
                tokio::select! {
                    biased;
                    _ = stop.changed() => break,
                    _ = timer.tick() => {}
                }
                let repos_dir = repos_dir.clone();
                // Keep a blocked filesystem observation off the socket task and
                // retain the executor permit until the submitted job completes.
                let sample = crate::blocking::run_short_blocking(move || {
                    sample(
                        Path::new("/proc"),
                        Path::new("/sys/fs/cgroup"),
                        repos_dir.as_deref(),
                    )
                });
                tokio::select! {
                    biased;
                    _ = stop.changed() => break,
                    result = sample => {
                        *resources.snapshot.write().unwrap_or_else(std::sync::PoisonError::into_inner) =
                            result.unwrap_or_default();
                    }
                }
            }
        }))
    }
}

/// Dropping the client run future cancels its sampler as well.
pub(super) struct SamplerTask(tokio::task::JoinHandle<()>);
impl Drop for SamplerTask {
    fn drop(&mut self) {
        self.0.abort();
    }
}

fn sample(proc: &Path, cgroup_root: &Path, repos: Option<&Path>) -> Snapshot {
    let (mem_used, mem_available) = memory(proc, cgroup_root).unwrap_or((UNAVAILABLE, UNAVAILABLE));
    let (disk_used, disk_available) = repos
        .and_then(|path| disk(path).ok())
        .unwrap_or((UNAVAILABLE, UNAVAILABLE));
    Snapshot {
        mem_used,
        mem_available,
        disk_used,
        disk_available,
    }
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid resource observation")
}

fn memory(proc: &Path, root: &Path) -> io::Result<(u64, u64)> {
    // Hosts without a unified cgroup hierarchy use MemAvailable directly.
    let own = match std::fs::read_to_string(proc.join("self/cgroup")) {
        Ok(text) => text,
        Err(error) if error.kind() == io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(error),
    };
    if let Some(relative) = own.lines().find_map(|line| line.strip_prefix("0::")) {
        if !relative.starts_with('/')
            || Path::new(relative)
                .components()
                .any(|c| matches!(c, Component::ParentDir))
        {
            return Err(invalid());
        }
        let mut level = root.join(relative.trim_start_matches('/'));
        let mut tightest: Option<(u64, u64)> = None;
        loop {
            match std::fs::read_to_string(level.join("memory.max")) {
                Ok(maximum) if maximum.trim() == "max" => {}
                Ok(maximum) => {
                    let maximum = maximum.trim().parse::<u64>().map_err(|_| invalid())?;
                    let current = std::fs::read_to_string(level.join("memory.current"))?
                        .trim()
                        .parse::<u64>()
                        .map_err(|_| invalid())?;
                    let remaining = maximum.saturating_sub(current);
                    if tightest.is_none_or(|(_, available)| remaining < available) {
                        tightest = Some((current, remaining));
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
            if level == root {
                break;
            }
            if !level.pop() || !level.starts_with(root) {
                return Err(invalid());
            }
        }
        if let Some(limited) = tightest {
            return Ok(limited);
        }
    }
    meminfo(&std::fs::read_to_string(proc.join("meminfo"))?)
}

fn meminfo(text: &str) -> io::Result<(u64, u64)> {
    let mut total = None;
    let mut available = None;
    for line in text.lines() {
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let destination = match key {
            "MemTotal" => &mut total,
            "MemAvailable" => &mut available,
            _ => continue,
        };
        let mut words = value.split_whitespace();
        let bytes = words
            .next()
            .and_then(|n| n.parse::<u64>().ok())
            .and_then(|n| n.checked_mul(1024))
            .ok_or_else(invalid)?;
        if words.next() != Some("kB") || words.next().is_some() || destination.is_some() {
            return Err(invalid());
        }
        *destination = Some(bytes);
    }
    let total = total.ok_or_else(invalid)?;
    let available = available.ok_or_else(invalid)?;
    Ok((total.checked_sub(available).ok_or_else(invalid)?, available))
}

fn disk(path: &Path) -> io::Result<(u64, u64)> {
    let stat = rustix::fs::statvfs(path).map_err(io::Error::from)?;
    disk_counts(stat.f_blocks, stat.f_bfree, stat.f_bavail, stat.f_frsize)
}

fn disk_counts(blocks: u64, free: u64, available: u64, fragment: u64) -> io::Result<(u64, u64)> {
    if fragment == 0 || available > free {
        return Err(invalid());
    }
    let used = blocks
        .checked_sub(free)
        .and_then(|n| n.checked_mul(fragment))
        .ok_or_else(invalid)?;
    let available = available.checked_mul(fragment).ok_or_else(invalid)?;
    Ok((used, available))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payload_is_versioned_big_endian_and_defaults_to_sentinels() {
        let sample = Snapshot {
            mem_used: 0x0102030405060708,
            mem_available: 9,
            disk_used: 10,
            disk_available: 11,
        };
        let payload = sample.payload(crate::redaction::RegistrySize {
            needles: 250_000,
            bytes: 32 * 1024 * 1024,
            full: true,
        });
        assert_eq!(payload.len(), 42);
        assert_eq!(&payload[..9], &[2, 1, 2, 3, 4, 5, 6, 7, 8]);
        for (i, expected) in [sample.mem_used, 9, 10, 11].into_iter().enumerate() {
            assert_eq!(
                u64::from_be_bytes(payload[1 + i * 8..9 + i * 8].try_into().unwrap()),
                expected
            );
        }
        assert_eq!(Resources::default().payload()[1..33], [255; 32]);
        assert_eq!(
            u32::from_be_bytes(payload[33..37].try_into().unwrap()),
            250_000
        );
        assert_eq!(
            u32::from_be_bytes(payload[37..41].try_into().unwrap()),
            32 * 1024 * 1024
        );
        assert_eq!(payload[41], 1);
    }

    fn fixture() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("proc/self")).unwrap();
        std::fs::create_dir_all(dir.path().join("cgroup/parent/leaf")).unwrap();
        std::fs::write(
            dir.path().join("proc/self/cgroup"),
            "7:cpu:/elsewhere\n0::/parent/leaf\n",
        )
        .unwrap();
        std::fs::write(
            dir.path().join("proc/meminfo"),
            "MemTotal: 100 kB\nMemAvailable: 40 kB\n",
        )
        .unwrap();
        dir
    }
    fn limit(dir: &Path, level: &str, max: &str, current: &str) {
        let level = dir.join("cgroup").join(level);
        std::fs::write(level.join("memory.max"), max).unwrap();
        std::fs::write(level.join("memory.current"), current).unwrap();
    }
    fn read(dir: &Path) -> io::Result<(u64, u64)> {
        memory(&dir.join("proc"), &dir.join("cgroup"))
    }

    #[test]
    fn nested_cgroups_choose_smallest_remaining_and_saturate() {
        let dir = fixture();
        let dir = dir.path();
        limit(dir, "parent/leaf", "1000", "100");
        limit(dir, "parent", "5000", "4800");
        limit(dir, "", "max", "10000");
        assert_eq!(read(dir).unwrap(), (4800, 200));
        limit(dir, "parent/leaf", "1000", "1100");
        assert_eq!(read(dir).unwrap(), (1100, 0));
        limit(dir, "", "10000", "11000");
        limit(dir, "parent/leaf", "max", "100");
        assert_eq!(read(dir).unwrap(), (11000, 0));
    }
    #[test]
    fn unlimited_cgroups_and_non_v2_hosts_use_meminfo() {
        let dir = fixture();
        limit(dir.path(), "parent/leaf", "max", "1");
        assert_eq!(read(dir.path()).unwrap(), (60 * 1024, 40 * 1024));
        std::fs::write(dir.path().join("proc/self/cgroup"), "3:memory:/legacy").unwrap();
        assert_eq!(read(dir.path()).unwrap(), (60 * 1024, 40 * 1024));
    }
    #[test]
    fn invalid_memory_is_unavailable_without_hiding_valid_disk() {
        let dir = fixture();
        limit(dir.path(), "parent", "100", "bad");
        let sample = sample(
            &dir.path().join("proc"),
            &dir.path().join("cgroup"),
            Some(dir.path()),
        );
        assert_eq!(
            (sample.mem_used, sample.mem_available),
            (UNAVAILABLE, UNAVAILABLE)
        );
        assert_ne!(sample.disk_available, UNAVAILABLE);
        std::fs::write(dir.path().join("proc/self/cgroup"), "0::/../../escape").unwrap();
        assert!(read(dir.path()).is_err());
    }
    #[test]
    fn meminfo_requires_available_kilobytes_and_checked_arithmetic() {
        for text in [
            "MemTotal: 100 kB",
            "MemTotal: 10 kB\nMemAvailable: 11 kB",
            "MemTotal: 100 B\nMemAvailable: 1 kB",
            "MemTotal: 18446744073709551615 kB\nMemAvailable: 1 kB",
        ] {
            assert!(meminfo(text).is_err());
        }
        assert_eq!(
            meminfo("MemTotal: 10 kB\nMemAvailable: 0 kB").unwrap(),
            (10240, 0)
        );
    }
    #[test]
    fn disk_uses_unprivileged_available_and_fragment_size() {
        assert_eq!(
            disk_counts(100, 40, 30, 4096).unwrap(),
            (60 * 4096, 30 * 4096)
        );
        for values in [
            (1, 2, 0, 4096),
            (100, 40, 41, 4096),
            (u64::MAX, 0, 0, 4096),
            (1, 0, 0, 0),
        ] {
            assert!(disk_counts(values.0, values.1, values.2, values.3).is_err());
        }
        assert!(disk(Path::new("/does-not-exist/unc-resource-sample")).is_err());
    }
    #[test]
    fn observation_failures_and_missing_repos_are_sentinels() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(sample(dir.path(), dir.path(), None), Snapshot::default());
    }
    #[tokio::test]
    async fn sampler_can_stop_before_start_without_collecting() {
        let resources = Arc::new(Resources::default());
        resources.stop();
        let mut task = resources.start(None);
        tokio::time::timeout(Duration::from_secs(1), &mut task.0)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(resources.payload()[1..33], [255; 32]);
    }
}
