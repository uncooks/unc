//! Root guest initialization. Root helpers resolve exclusively through system paths.
mod banner;
mod conntrack;
mod env;
mod initdata;
mod luks;
mod mounts;
mod prepare;
mod signals;
mod spawn;
mod storage;
mod threads;

use crate::timing::DeadlineCommand;
use std::{ffi::OsString, io, path::Path, process::Command, time::Duration};

const INIT_COMMAND_TIMEOUT: Duration = Duration::from_secs(120);
const INIT_STORAGE_TIMEOUT: Duration = Duration::from_secs(300);

fn command_timeout(command: &Command) -> Duration {
    match Path::new(command.get_program())
        .file_name()
        .and_then(|name| name.to_str())
    {
        Some("mkfs.ext4" | "resize2fs" | "cryptsetup") => INIT_STORAGE_TIMEOUT,
        _ => INIT_COMMAND_TIMEOUT,
    }
}

const SYSTEM_DIRS: [&str; 6] = [
    "/usr/local/sbin",
    "/usr/local/bin",
    "/usr/sbin",
    "/usr/bin",
    "/sbin",
    "/bin",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    Kata,
    Plain,
}
impl Mode {
    fn name(self) -> &'static str {
        match self {
            Mode::Kata => "kata",
            Mode::Plain => "plain",
        }
    }
}
fn fatal_line(mode: Option<Mode>, error: &io::Error) -> String {
    format!(
        "unc-init: mode={} FATAL: {error}",
        mode.map_or("none", Mode::name)
    )
}

struct Options {
    mode: Option<Mode>,
    prepare: Option<OsString>,
    command: Vec<OsString>,
}
impl Options {
    fn parse(mut args: Vec<OsString>) -> Result<Self, String> {
        let mut mode = None;
        let mut prepare = None;
        while let Some(arg) = args.first() {
            if arg == "--" {
                args.remove(0);
                break;
            }
            if arg == "--mode" || arg == "--prepare" {
                if args.len() < 2 {
                    return Err("missing init option value".into());
                }
                let flag = args.remove(0);
                let value = args.remove(0);
                if flag == "--mode" {
                    mode = Some(match value.to_str() {
                        Some("kata") => Mode::Kata,
                        Some("plain") => Mode::Plain,
                        _ => return Err("mode must be kata or plain".into()),
                    });
                } else {
                    prepare = Some(value);
                }
            } else {
                break;
            }
        }
        if args.is_empty() {
            return Err(
                "usage: unc-init [--mode kata|plain] [--prepare <script>] -- <command> [args...]"
                    .into(),
            );
        }
        if prepare.is_some() && mode.is_none() {
            return Err("--prepare requires --mode".into());
        }
        Ok(Self {
            mode,
            prepare,
            command: args,
        })
    }
}

fn system_command(name: &str) -> io::Result<Command> {
    SYSTEM_DIRS
        .iter()
        .map(|dir| Path::new(dir).join(name))
        .find(|path| path.is_file())
        .map(|path| {
            let mut cmd = Command::new(path);
            cmd.env("PATH", SYSTEM_DIRS.join(":"));
            cmd
        })
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                format!("required system command {name} missing"),
            )
        })
}
fn checked(command: &mut Command) -> io::Result<()> {
    let timeout = command_timeout(command);
    let status = command.deadline_status(timeout)?;
    if status.success() {
        Ok(())
    } else {
        Err(io::Error::other(format!(
            "system command failed ({status})"
        )))
    }
}

pub fn run() {
    let result = Options::parse(std::env::args_os().skip(1).collect());
    let options = result.unwrap_or_else(|message| {
        eprintln!("unc-init: {message}");
        std::process::exit(2)
    });
    signals::initialize();
    match setup(&options) {
        Ok(prepared) => signals::run(prepared),
        Err(error) => {
            eprintln!("{}", fatal_line(options.mode, &error.error));
            std::process::exit(error.exit_code);
        }
    }
}

struct Prepared {
    command: Command,
    warnings: Option<prepare::Warnings>,
    store: Option<luks::OpenedStore>,
}

#[derive(Debug)]
struct SetupError {
    error: io::Error,
    exit_code: i32,
}
impl From<io::Error> for SetupError {
    fn from(error: io::Error) -> Self {
        Self {
            error,
            exit_code: 1,
        }
    }
}
fn setup(options: &Options) -> Result<Prepared, SetupError> {
    let Some(mode) = options.mode else {
        let mut command = Command::new(&options.command[0]);
        command.args(&options.command[1..]);
        return Ok(Prepared {
            command,
            warnings: None,
            store: None,
        });
    };
    let mut boot = banner::Boot::new(mode);
    if mode == Mode::Kata {
        mounts::prepare(&mut boot.warnings);
        boot.threads = Some(threads::raise(&mut boot.warnings));
        boot.conntrack = Some(conntrack::raise(&mut boot.warnings));
    }
    let api_key = std::env::var("UNC_RUNTIME_API_KEY")
        .ok()
        .map(crate::kbs::SecretString::new);
    std::env::remove_var("UNC_RUNTIME_API_KEY");
    let target = crate::kbs::bootstrap::ConnectTarget::from_child_argv(&options.command)
        .transpose()
        .map_err(io::Error::other)?;
    let init_data = if mode == Mode::Kata {
        initdata::discover()?
    } else {
        None
    };
    let trustee = init_data
        .map(|text| crate::kbs::trustee::TrusteeIdentity::new(text.as_str().into()))
        .transpose()
        .map_err(|_| io::Error::other("invalid Kata init data"))?;
    let admission = match &target {
        Some(target) => Some(fetch(
            target,
            api_key
                .as_ref()
                .ok_or_else(|| io::Error::other("runtime connect requires UNC_RUNTIME_API_KEY"))?,
            trustee.as_ref(),
        )?),
        None => None,
    };
    if let Some(admission) = &admission {
        boot.account = Some(admission.account_id.clone());
        match &admission.mode {
            crate::kbs::bootstrap::AdmissionMode::Local { .. } => {
                boot.attestation = "software";
                boot.keys = "cp-broker";
            }
            crate::kbs::bootstrap::AdmissionMode::Trustee(_) => {
                boot.attestation = "hardened";
                boot.keys = "trustee";
            }
        }
    }
    let mut payload = match (&target, &api_key, &admission) {
        (Some(target), Some(key), Some(admission)) => {
            let mut payload =
                crate::kbs::bootstrap::BootstrapPayload::from_admission(target, key, admission);
            payload.store = crate::kbs::bootstrap::StoreReport::preflight();
            payload.encode().map_err(io::Error::other)?;
            Some(payload)
        }
        _ => None,
    };
    let encryption_requested = std::env::var("UNC_STORE_ENCRYPTION").as_deref() != Ok("plain");
    let store = if mode == Mode::Kata {
        let device = std::env::var_os("UNC_STORE_DEVICE")
            .ok_or_else(|| io::Error::other("set UNC_STORE_DEVICE"))?;
        luks::prepare(
            Path::new(&device),
            admission.as_ref(),
            encryption_requested,
            &mut boot,
        )?
    } else {
        None
    };
    let payload = payload
        .as_mut()
        .map(|payload| {
            payload.store = boot.store_report.clone();
            payload.encode().map_err(io::Error::other)
        })
        .transpose()?;
    let warnings = options
        .prepare
        .as_ref()
        .map(|script| prepare::run(Path::new(script), &mut boot.warnings))
        .transpose()?;
    let user = std::env::var("RUN_AS_USER").unwrap_or_else(|_| "unc".into());
    boot.user = user.clone();
    let command = spawn::command(
        &user,
        &options.command,
        payload.as_ref().map(|p| p.as_slice()),
    )?;
    boot.print();
    Ok(Prepared {
        command,
        warnings,
        store,
    })
}

fn admission_failure(
    error: &crate::kbs::bootstrap::FetchError,
    hardened: bool,
    failures: &mut u8,
) -> Option<SetupError> {
    use crate::kbs::bootstrap::FetchError;
    let exit_code = match error {
        FetchError::Unauthorized => {
            if hardened {
                78
            } else {
                1
            }
        }
        FetchError::Fatal | FetchError::UnexpectedStatus { .. } => 1,
        FetchError::Trustee => {
            *failures += 1;
            if *failures < 10 {
                return None;
            }
            1
        }
        FetchError::Retry { .. } | FetchError::Restart => {
            *failures = 0;
            return None;
        }
    };
    Some(SetupError {
        error: io::Error::other(error.to_string()),
        exit_code,
    })
}

fn fetch(
    target: &crate::kbs::bootstrap::ConnectTarget,
    key: &crate::kbs::SecretString,
    trustee: Option<&crate::kbs::trustee::TrusteeIdentity>,
) -> Result<crate::kbs::bootstrap::Admission, SetupError> {
    use crate::kbs::bootstrap::{fetch_admission, FetchError};
    use std::time::Duration;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let result=runtime.block_on(async {
        let mut delay=Duration::from_secs(1);
        let mut trustee_failures=0;
        loop {
            let fetched=match trustee {
                Some(identity)=>crate::kbs::trustee::fetch(target,key,identity).await,
                None=>fetch_admission(target,key).await,
            };
            match fetched {
                Ok(admission)=>return Ok(admission),
                Err(error)=>{
                    if let Some(error)=admission_failure(&error,trustee.is_some(),&mut trustee_failures){return Err(error);}
                    eprintln!("unc-init: waiting for control plane (docker readiness/liveness remains unavailable until admission)");
                    let wait=match error {FetchError::Retry{retry_after:Some(wait)}=>wait,_=>delay};
                    tokio::time::sleep(wait).await;
                    delay=(delay*2).min(Duration::from_secs(30));
                }
            }
        }
    });
    // Resolver workers and HTTP state finish before root forks any subprocess.
    drop(runtime);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn finite_init_commands_select_storage_or_metadata_budgets() {
        for name in ["/sbin/cryptsetup", "/sbin/mkfs.ext4", "/usr/sbin/resize2fs"] {
            assert_eq!(command_timeout(&Command::new(name)), INIT_STORAGE_TIMEOUT);
        }
        for name in ["/sbin/blkid", "/bin/mount", "/bin/chown", "/sbin/wipefs"] {
            assert_eq!(command_timeout(&Command::new(name)), INIT_COMMAND_TIMEOUT);
        }
    }

    #[test]
    fn hardened_exit_codes_and_consecutive_failure_budget() {
        use crate::kbs::bootstrap::FetchError;
        let mut count = 0;
        assert_eq!(
            admission_failure(&FetchError::Unauthorized, true, &mut count)
                .unwrap()
                .exit_code,
            78
        );
        assert_eq!(
            admission_failure(&FetchError::Unauthorized, false, &mut count)
                .unwrap()
                .exit_code,
            1
        );
        for _ in 0..9 {
            assert!(admission_failure(&FetchError::Trustee, true, &mut count).is_none());
        }
        assert_eq!(
            admission_failure(&FetchError::Trustee, true, &mut count)
                .unwrap()
                .exit_code,
            1
        );
        assert!(
            admission_failure(&FetchError::Retry { retry_after: None }, true, &mut count).is_none()
        );
        assert_eq!(count, 0);
    }

    #[test]
    fn init_options_leave_workload_flags_untouched() {
        let parse = |args: &[&str]| Options::parse(args.iter().map(OsString::from).collect());
        let opts = parse(&[
            "--mode",
            "kata",
            "--prepare",
            "/script",
            "--",
            "runtime",
            "connect",
            "--url",
            "ws://cp",
        ])
        .unwrap();
        assert_eq!(opts.mode, Some(Mode::Kata));
        assert_eq!(opts.command, vec!["runtime", "connect", "--url", "ws://cp"]);
        assert!(parse(&["--mode", "unknown", "true"]).is_err());
        assert!(parse(&["--prepare", "/script", "true"]).is_err());
        assert!(parse(&["--"]).is_err());
        assert_eq!(parse(&["true"]).unwrap().mode, None);
        let error = io::Error::other("boom");
        assert_eq!(
            fatal_line(Some(Mode::Kata), &error),
            "unc-init: mode=kata FATAL: boom"
        );
        assert_eq!(
            fatal_line(Some(Mode::Plain), &error),
            "unc-init: mode=plain FATAL: boom"
        );
        assert_eq!(fatal_line(None, &error), "unc-init: mode=none FATAL: boom");
    }
}
