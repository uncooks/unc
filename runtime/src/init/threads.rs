use std::{io, path::Path};
const TARGET: u64 = 131072;

fn raise_file(path: &Path) -> io::Result<u64> {
    let read = || {
        std::fs::read_to_string(path)?
            .trim()
            .parse::<u64>()
            .map_err(io::Error::other)
    };
    if read()? < TARGET {
        std::fs::write(path, format!("{TARGET}\n"))?;
    }
    read()
}
pub(super) fn raise(warnings: &mut Vec<String>) -> (u64, u64) {
    let tmax = match raise_file(Path::new("/proc/sys/kernel/threads-max")) {
        Ok(value) => value,
        Err(error) => {
            warnings.push(format!("thread budget: {error}"));
            std::fs::read_to_string("/proc/sys/kernel/threads-max")
                .ok()
                .and_then(|s| s.trim().parse().ok())
                .unwrap_or(0)
        }
    };
    let mut limit: libc::rlimit = unsafe { std::mem::zeroed() };
    if tmax > 0 {
        let wanted = libc::rlimit {
            rlim_cur: tmax / 2,
            rlim_max: tmax / 2,
        };
        if unsafe { libc::setrlimit(libc::RLIMIT_NPROC, &wanted) } != 0 {
            warnings.push(format!("RLIMIT_NPROC: {}", io::Error::last_os_error()));
        }
    }
    unsafe {
        libc::getrlimit(libc::RLIMIT_NPROC, &mut limit);
    }
    (tmax, limit.rlim_cur)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fixed_budget_only_raises() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("threads");
        for (initial, expected) in [(3190, 131072), (262144, 262144)] {
            std::fs::write(&path, initial.to_string()).unwrap();
            assert_eq!(raise_file(&path).unwrap(), expected);
            assert_eq!(expected / 2, if initial < 131072 { 65536 } else { 131072 });
        }
    }
}
