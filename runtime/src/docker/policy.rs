//! The request filter the labeling proxy runs before forwarding.
//!
//! Attribution labeling ([`super::proxy`]) stops accidental leaks. This stops
//! deliberate ones: a create (or exec, volume, archive, start) that would hand
//! a container privilege the agent does not have, or a host path outside the
//! agent's own trees. See the proxy header for how the two fit together and
//! for the one race that survives.
//!
//! Everything here is pure except [`Policy::resolve_root`], which walks the
//! filesystem to resolve a bind root without following a symlink at any depth.
//! The proxy does the network I/O (inspect, volume lookup) and feeds the
//! results back in.
//!
//! ## Matching the daemon's decode
//!
//! The daemon decodes request bodies with Go's `encoding/json`, which matches
//! struct field names case-insensitively and lets a later duplicate key win
//! only when it carries a value (a trailing `null` does not clear a `true`
//! bool). An exact-case `Value` lookup after `serde_json`'s last-wins
//! collapse would therefore read something different from what the daemon runs.
//! So a body is parsed through [`parse_strict`], which rejects any key that
//! repeats under case folding before a `Value` exists, and the proxy forwards
//! the re-serialized [`Value`] this module validated, never the original bytes.
//! Lookups then use [`get_ci`], case-insensitive like the daemon.

use std::path::PathBuf;

use serde_json::{Map, Value};

use crate::safe_remove::PinnedRoot;

/// Why a request was refused. [`Reason::Malformed`] maps to 400, everything
/// else to 403.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reason {
    /// A privileged or host-reaching option. The string is agent-facing.
    Denied(String),
    /// The body or path could not be classified safely.
    Malformed(String),
}

impl Reason {
    pub fn message(&self) -> &str {
        match self {
            Reason::Denied(m) | Reason::Malformed(m) => m,
        }
    }
}

type Checked = Result<(), Reason>;

/// One allowed bind root: an admitted directory descriptor plus a relative
/// path below it. The relative path is walked with `O_NOFOLLOW` on every
/// component at check time, so replacing any ancestor with a symlink voids the
/// root rather than redirecting it.
#[derive(Clone)]
pub struct BindRoot {
    anchor: PinnedRoot,
    relative: PathBuf,
}

impl BindRoot {
    /// `relative` empty means the anchor directory itself.
    pub fn new(anchor: PinnedRoot, relative: PathBuf) -> Self {
        Self { anchor, relative }
    }

    /// Resolve to a canonical path with no symlink in any component below the
    /// anchor, or `None` when a component is missing or is a symlink.
    fn resolve(&self) -> Option<PathBuf> {
        if self.relative.as_os_str().is_empty() {
            // The anchor was admitted with a no-follow open and canonicalized.
            return Some(self.anchor.path().to_path_buf());
        }
        // `child` opens each component with O_NOFOLLOW|O_DIRECTORY, so a
        // symlink or a non-directory anywhere below the anchor errors out.
        let resolved = self.anchor.child(&self.relative, false).ok()?;
        Some(resolved.path().to_path_buf())
    }
}

/// The filter for one proxy. A per-agent proxy carries its bind roots; the
/// fallback proxy carries none and allows only the socket exceptions.
#[derive(Clone)]
pub struct Policy {
    roots: Vec<BindRoot>,
    /// Canonical socket paths a container may bind (its own proxy socket, the
    /// fallback socket). These route through a filtering proxy, so a container
    /// that gets one cannot reach the raw daemon.
    socket_exceptions: Vec<PathBuf>,
}

impl Policy {
    pub fn new(roots: Vec<BindRoot>, socket_exceptions: Vec<PathBuf>) -> Self {
        Self {
            roots,
            socket_exceptions,
        }
    }

    /// The fallback proxy: no worktree, only its socket exceptions.
    pub fn fallback(socket_exceptions: Vec<PathBuf>) -> Self {
        Self {
            roots: Vec::new(),
            socket_exceptions,
        }
    }

    // --- request entry points -------------------------------------------

    /// `POST /containers/create` body.
    pub fn check_container_create(&self, body: &Value) -> Checked {
        let host_config = get_ci(body, "HostConfig");
        if let Some(hc) = host_config {
            self.check_host_config(hc)?;
            if let Some(binds) = get_ci(hc, "Binds") {
                self.check_binds(binds)?;
            }
        }
        // Mounts live under HostConfig; some clients also accept a top-level
        // Mounts, so check both spellings.
        for mounts in [
            host_config.and_then(|hc| get_ci(hc, "Mounts")),
            get_ci(body, "Mounts"),
        ]
        .into_iter()
        .flatten()
        {
            self.check_mounts(mounts)?;
        }
        Ok(())
    }

    /// `POST /containers/{id}/update` body.
    pub fn check_container_update(&self, body: &Value) -> Checked {
        check_restart_policy(get_ci(body, "RestartPolicy"))?;
        check_devices(body)?;
        Ok(())
    }

    /// `POST /containers/{id}/exec` body.
    pub fn check_exec_create(&self, body: &Value) -> Checked {
        if truthy(get_ci(body, "Privileged")) {
            return Err(denied("privileged exec is not allowed"));
        }
        Ok(())
    }

    /// `POST /volumes/create` body.
    pub fn check_volume_create(&self, body: &Value) -> Checked {
        check_local_volume(get_ci(body, "Driver"), get_ci(body, "DriverOpts"))
    }

    /// A container's `HostConfig` plus its `Mounts`, from an inspect response,
    /// re-checked before a start or an archive/export remounts the sources.
    pub fn check_inspect(&self, container: &Value) -> Checked {
        if let Some(hc) = get_ci(container, "HostConfig") {
            self.check_host_config(hc)?;
        }
        if let Some(Value::Array(mounts)) = get_ci(container, "Mounts") {
            for m in mounts {
                // Volume and tmpfs mounts are daemon storage; a named
                // volume's backing options are checked separately by the
                // proxy via GET /volumes/{name}.
                if get_ci(m, "Type").and_then(Value::as_str) == Some("bind") {
                    let source = get_ci(m, "Source").and_then(Value::as_str).unwrap_or("");
                    self.check_source(source)?;
                }
            }
        }
        Ok(())
    }

    /// A `GET /volumes/{name}` response for a volume a container reuses.
    pub fn check_volume(&self, volume: &Value) -> Checked {
        check_local_volume(get_ci(volume, "Driver"), get_ci(volume, "Options"))
    }

    // --- building blocks ------------------------------------------------

    fn check_host_config(&self, hc: &Value) -> Checked {
        if truthy(get_ci(hc, "Privileged")) {
            return Err(denied("privileged containers are not allowed"));
        }
        if let Some(Value::Array(caps)) = get_ci(hc, "CapAdd") {
            if !caps.is_empty() {
                return Err(denied("adding capabilities is not allowed"));
            }
        }
        for (field, label) in [
            ("PidMode", "host PID namespace"),
            ("IpcMode", "host IPC namespace"),
            ("UTSMode", "host UTS namespace"),
            ("CgroupnsMode", "host cgroup namespace"),
            ("NetworkMode", "host network namespace"),
            ("UsernsMode", "host user namespace"),
        ] {
            if is_host_mode(get_ci(hc, field)) {
                return Err(denied(&format!("{label} is not allowed")));
            }
        }
        check_devices(hc)?;
        check_security_opt(get_ci(hc, "SecurityOpt"))?;
        check_restart_policy(get_ci(hc, "RestartPolicy"))?;
        Ok(())
    }

    fn check_mounts(&self, mounts: &Value) -> Checked {
        let Value::Array(list) = mounts else {
            return Ok(());
        };
        for m in list {
            match get_ci(m, "Type").and_then(Value::as_str) {
                Some("bind") => {
                    let source = get_ci(m, "Source").and_then(Value::as_str).unwrap_or("");
                    self.check_source(source)?;
                }
                Some("volume") => {
                    if let Some(vo) = get_ci(m, "VolumeOptions") {
                        if let Some(dc) = get_ci(vo, "DriverConfig") {
                            check_local_volume(get_ci(dc, "Name"), get_ci(dc, "Options"))?;
                        }
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }

    /// A `HostConfig.Binds` list, `"src:dst[:opts]"`. Only entries whose source
    /// is an absolute host path are binds; a name source is a volume.
    pub fn check_binds(&self, binds: &Value) -> Checked {
        let Value::Array(list) = binds else {
            return Ok(());
        };
        for entry in list {
            let Some(spec) = entry.as_str() else { continue };
            let source = spec.split(':').next().unwrap_or("");
            if source.starts_with('/') {
                self.check_source(source)?;
            }
        }
        Ok(())
    }

    /// A single bind source path. Allowed when it is a socket exception or
    /// resolves under an allowed root.
    fn check_source(&self, source: &str) -> Checked {
        if source.is_empty() {
            return Err(denied("bind mount with no source is not allowed"));
        }
        let canonical = match std::fs::canonicalize(source) {
            Ok(p) => p,
            // A missing source would be created by the daemon as root; deny.
            Err(_) => return Err(denied(&format!("bind source {source} does not exist"))),
        };
        // Canonicalize each exception at check time: the socket may not have
        // existed when the policy was built, and `/var/run` is a symlink to
        // `/run` on Debian, so the same socket has two spellings.
        if self
            .socket_exceptions
            .iter()
            .filter_map(|s| std::fs::canonicalize(s).ok())
            .any(|c| c == canonical)
        {
            return Ok(());
        }
        for root in &self.roots {
            if let Some(resolved) = root.resolve() {
                if canonical == resolved || canonical.starts_with(&resolved) {
                    return Ok(());
                }
            }
        }
        Err(denied(&format!(
            "bind mount of {source} is outside the agent's workspace"
        )))
    }
}

// --- field helpers ------------------------------------------------------

/// Case-insensitive object lookup, matching the daemon's decoder.
pub fn get_ci<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value
        .as_object()?
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .map(|(_, v)| v)
}

/// A JSON bool that reads as true, the way Go decodes a bool field.
fn truthy(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::Bool(true)))
}

/// Whether a namespace-mode field asks for the host (or a bare `host`).
fn is_host_mode(value: Option<&Value>) -> bool {
    match value.and_then(Value::as_str) {
        Some(s) => s == "host" || s.starts_with("host:"),
        None => false,
    }
}

fn check_devices(hc: &Value) -> Checked {
    for (field, label) in [
        ("Devices", "device passthrough"),
        ("DeviceCgroupRules", "device cgroup rules"),
        ("DeviceRequests", "device requests"),
    ] {
        if let Some(Value::Array(list)) = get_ci(hc, field) {
            if !list.is_empty() {
                return Err(denied(&format!("{label} is not allowed")));
            }
        }
    }
    Ok(())
}

fn check_security_opt(value: Option<&Value>) -> Checked {
    let Some(Value::Array(opts)) = value else {
        return Ok(());
    };
    for opt in opts {
        let Some(s) = opt.as_str() else { continue };
        let lower = s.to_ascii_lowercase();
        let norm = lower.replace(' ', "").replace('=', ":");
        let denied_opt = norm == "seccomp:unconfined"
            || norm == "apparmor:unconfined"
            || norm == "label:disable"
            || norm == "systempaths:unconfined"
            || norm == "no-new-privileges:false";
        if denied_opt {
            return Err(denied(&format!("security option {s} is not allowed")));
        }
    }
    Ok(())
}

/// Any restart policy other than empty or `no` lets the daemon restart a
/// container, which remounts its binds with no proxy-visible request.
fn check_restart_policy(value: Option<&Value>) -> Checked {
    let Some(policy) = value else { return Ok(()) };
    match get_ci(policy, "Name").and_then(Value::as_str) {
        None | Some("") | Some("no") => Ok(()),
        Some(name) => Err(denied(&format!("restart policy {name} is not allowed"))),
    }
}

/// A local volume. Allowed with no options, or a tmpfs whose options are a
/// safe subset. Everything else (bind/rbind, proc, sysfs, device paths,
/// network filesystems, a non-local driver) is refused.
fn check_local_volume(driver: Option<&Value>, opts: Option<&Value>) -> Checked {
    match driver.and_then(Value::as_str) {
        None | Some("") | Some("local") => {}
        Some(other) => return Err(denied(&format!("volume driver {other} is not allowed"))),
    }
    let Some(opts) = opts else { return Ok(()) };
    let Some(map) = opts.as_object() else {
        return Ok(());
    };
    if map.is_empty() {
        return Ok(());
    }
    let ty = get_ci(opts, "type").and_then(Value::as_str).unwrap_or("");
    let device = get_ci(opts, "device").and_then(Value::as_str).unwrap_or("");
    if ty != "tmpfs" || (!device.is_empty() && device != "tmpfs") {
        return Err(denied("only tmpfs or optionless local volumes are allowed"));
    }
    if let Some(o) = get_ci(opts, "o").and_then(Value::as_str) {
        for flag in o.split(',').filter(|f| !f.is_empty()) {
            let name = flag.split('=').next().unwrap_or("");
            if !matches!(name, "size" | "mode" | "uid" | "gid" | "nr_inodes") {
                return Err(denied(&format!("tmpfs option {flag} is not allowed")));
            }
        }
    }
    // Any key beyond type/device/o on a tmpfs is unexpected; refuse it.
    for key in map.keys() {
        if !matches!(key.to_ascii_lowercase().as_str(), "type" | "device" | "o") {
            return Err(denied(&format!("volume option {key} is not allowed")));
        }
    }
    Ok(())
}

fn denied(message: &str) -> Reason {
    Reason::Denied(format!("unc docker proxy: {message}"))
}

// --- strict JSON parse --------------------------------------------------

/// Parse a request body, rejecting any object key that repeats under ASCII
/// case folding anywhere in the tree. Returns 400-shaped reasons.
pub fn parse_strict(bytes: &[u8]) -> Result<Value, Reason> {
    let de = &mut serde_json::Deserializer::from_slice(bytes);
    let value = serde::de::Deserialize::deserialize(&mut *de)
        .map(|StrictValue(v)| v)
        .map_err(|e| Reason::Malformed(format!("unc docker proxy: invalid JSON: {e}")))?;
    de.end()
        .map_err(|e| Reason::Malformed(format!("unc docker proxy: trailing JSON: {e}")))?;
    Ok(value)
}

/// A `Value` whose object keys are checked for case-insensitive duplicates as
/// they are read, before last-wins collapse can hide one.
struct StrictValue(Value);

impl<'de> serde::de::Deserialize<'de> for StrictValue {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::de::Deserializer<'de>,
    {
        deserializer.deserialize_any(StrictVisitor).map(StrictValue)
    }
}

struct StrictVisitor;

impl<'de> serde::de::Visitor<'de> for StrictVisitor {
    type Value = Value;

    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("any valid JSON value")
    }

    fn visit_bool<E>(self, v: bool) -> Result<Value, E> {
        Ok(Value::Bool(v))
    }
    fn visit_i64<E>(self, v: i64) -> Result<Value, E> {
        Ok(Value::from(v))
    }
    fn visit_u64<E>(self, v: u64) -> Result<Value, E> {
        Ok(Value::from(v))
    }
    fn visit_f64<E>(self, v: f64) -> Result<Value, E> {
        Ok(Value::from(v))
    }
    fn visit_str<E>(self, v: &str) -> Result<Value, E> {
        Ok(Value::String(v.to_owned()))
    }
    fn visit_none<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_some<D>(self, d: D) -> Result<Value, D::Error>
    where
        D: serde::de::Deserializer<'de>,
    {
        serde::de::Deserialize::deserialize(d).map(|StrictValue(v)| v)
    }

    fn visit_seq<A>(self, mut seq: A) -> Result<Value, A::Error>
    where
        A: serde::de::SeqAccess<'de>,
    {
        let mut out = Vec::new();
        while let Some(StrictValue(v)) = seq.next_element()? {
            out.push(v);
        }
        Ok(Value::Array(out))
    }

    fn visit_map<A>(self, mut map: A) -> Result<Value, A::Error>
    where
        A: serde::de::MapAccess<'de>,
    {
        let mut out = Map::new();
        let mut folded: Vec<String> = Vec::new();
        while let Some(key) = map.next_key::<String>()? {
            let fold = key.to_ascii_lowercase();
            if folded.contains(&fold) {
                return Err(serde::de::Error::custom(format!(
                    "duplicate field {key:?} (case-insensitive)"
                )));
            }
            folded.push(fold);
            let StrictValue(v) = map.next_value()?;
            out.insert(key, v);
        }
        Ok(Value::Object(out))
    }
}

// --- route normalization ------------------------------------------------

/// A classified endpoint the policy cares about. Everything else forwards.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Route {
    ContainerCreate,
    VolumeCreate,
    ExecCreate {
        container: String,
    },
    ContainerUpdate {
        container: String,
    },
    /// Start, restart, archive and export: the daemon remounts the container's
    /// sources, so the inspect re-check runs first.
    Remount {
        container: String,
    },
    /// Plugin install/management and swarm entry: denied outright on a POST.
    PrivilegedManagement,
}

/// Normalize a raw request-target path the way the daemon routes on it:
/// percent-decode once, strip a leading `/vN.NN` version prefix. A path that
/// is still non-canonical after decoding (a stray `%`, a NUL, a `.`/`..`
/// segment, or `//`) is rejected so an encoded alias cannot dodge
/// classification.
pub fn normalize_path(raw: &str) -> Result<String, Reason> {
    let decoded: std::borrow::Cow<str> = percent_decode(raw)?;
    let path = strip_version_prefix(&decoded).to_string();
    if path.contains('\0')
        || path.contains('%')
        || path.contains("//")
        || path.split('/').any(|seg| seg == "." || seg == "..")
    {
        return Err(Reason::Malformed(format!(
            "unc docker proxy: non-canonical request path {raw}"
        )));
    }
    Ok(path)
}

/// Percent-decode once. A stray `%` not starting a valid escape is left in
/// place, which [`normalize_path`] then rejects.
fn percent_decode(raw: &str) -> Result<std::borrow::Cow<'_, str>, Reason> {
    percent_encoding::percent_decode_str(raw)
        .decode_utf8()
        .map_err(|_| Reason::Malformed("unc docker proxy: invalid percent-encoding".into()))
}

fn strip_version_prefix(path: &str) -> &str {
    let rest = match path.strip_prefix("/v") {
        Some(r) => r,
        None => return path,
    };
    let end = rest.find('/').unwrap_or(rest.len());
    let (version, tail) = rest.split_at(end);
    if !version.is_empty()
        && version.chars().all(|c| c.is_ascii_digit() || c == '.')
        && tail.starts_with('/')
    {
        tail
    } else {
        path
    }
}

/// Classify a POST path. Returns `None` for paths the policy does not gate
/// (they forward unchanged). GETs are classified by the caller only for the
/// remount endpoints; management reads forward.
pub fn classify_post(path: &str) -> Option<Route> {
    match path {
        "/containers/create" => return Some(Route::ContainerCreate),
        "/volumes/create" => return Some(Route::VolumeCreate),
        "/swarm/init" | "/swarm/join" => return Some(Route::PrivilegedManagement),
        "/plugins/create" | "/plugins/pull" => return Some(Route::PrivilegedManagement),
        _ => {}
    }
    if let Some(rest) = path.strip_prefix("/containers/") {
        if let Some(id) = rest.strip_suffix("/exec") {
            return Some(Route::ExecCreate {
                container: id.to_string(),
            });
        }
        if let Some(id) = rest.strip_suffix("/update") {
            return Some(Route::ContainerUpdate {
                container: id.to_string(),
            });
        }
        if let Some(id) = rest
            .strip_suffix("/start")
            .or_else(|| rest.strip_suffix("/restart"))
        {
            return Some(Route::Remount {
                container: id.to_string(),
            });
        }
    }
    if let Some(rest) = path.strip_prefix("/plugins/") {
        if rest.ends_with("/enable") || rest.ends_with("/upgrade") || rest.ends_with("/set") {
            return Some(Route::PrivilegedManagement);
        }
    }
    None
}

/// Classify a GET/HEAD/PUT path that remounts the container filesystem
/// (`archive`, `export`). These need the inspect re-check before forwarding.
pub fn classify_remount_read(path: &str) -> Option<Route> {
    let rest = path.strip_prefix("/containers/")?;
    let id = rest
        .strip_suffix("/archive")
        .or_else(|| rest.strip_suffix("/export"))?;
    Some(Route::Remount {
        container: id.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn empty_policy() -> Policy {
        Policy::new(Vec::new(), Vec::new())
    }

    fn parse(v: Value) -> Value {
        parse_strict(v.to_string().as_bytes()).unwrap()
    }

    #[test]
    fn privileged_create_is_denied() {
        let body = parse(json!({"Image": "alpine", "HostConfig": {"Privileged": true}}));
        assert!(matches!(
            empty_policy().check_container_create(&body),
            Err(Reason::Denied(_))
        ));
    }

    #[test]
    fn plain_create_passes() {
        let body = parse(json!({"Image": "alpine"}));
        assert!(empty_policy().check_container_create(&body).is_ok());
    }

    #[test]
    fn lowercase_privileged_is_denied() {
        let body = parse(json!({"hostconfig": {"privileged": true}}));
        assert!(empty_policy().check_container_create(&body).is_err());
    }

    #[test]
    fn host_namespaces_are_denied() {
        for field in ["PidMode", "NetworkMode", "UsernsMode", "IpcMode"] {
            let body = parse(json!({"HostConfig": {field: "host"}}));
            assert!(
                empty_policy().check_container_create(&body).is_err(),
                "{field}"
            );
        }
    }

    #[test]
    fn container_mode_network_passes() {
        let body = parse(json!({"HostConfig": {"NetworkMode": "container:abc"}}));
        assert!(empty_policy().check_container_create(&body).is_ok());
    }

    #[test]
    fn cap_add_and_devices_are_denied() {
        let caps = parse(json!({"HostConfig": {"CapAdd": ["SYS_ADMIN"]}}));
        assert!(empty_policy().check_container_create(&caps).is_err());
        let dev = parse(json!({"HostConfig": {"Devices": [{"PathOnHost": "/dev/kvm"}]}}));
        assert!(empty_policy().check_container_create(&dev).is_err());
    }

    #[test]
    fn security_opt_downgrades_are_denied() {
        for opt in [
            "seccomp=unconfined",
            "apparmor=unconfined",
            "no-new-privileges=false",
        ] {
            let body = parse(json!({"HostConfig": {"SecurityOpt": [opt]}}));
            assert!(
                empty_policy().check_container_create(&body).is_err(),
                "{opt}"
            );
        }
    }

    #[test]
    fn restart_policy_is_denied_in_create_and_update() {
        let create = parse(json!({"HostConfig": {"RestartPolicy": {"Name": "always"}}}));
        assert!(empty_policy().check_container_create(&create).is_err());
        let update = parse(json!({"RestartPolicy": {"Name": "unless-stopped"}}));
        assert!(empty_policy().check_container_update(&update).is_err());
        let ok = parse(json!({"RestartPolicy": {"Name": "no"}}));
        assert!(empty_policy().check_container_update(&ok).is_ok());
    }

    #[test]
    fn privileged_exec_is_denied_plain_passes() {
        let priv_exec = parse(json!({"Cmd": ["sh"], "Privileged": true}));
        assert!(empty_policy().check_exec_create(&priv_exec).is_err());
        let plain = parse(json!({"Cmd": ["sh"]}));
        assert!(empty_policy().check_exec_create(&plain).is_ok());
    }

    #[test]
    fn volume_bind_and_proc_denied_tmpfs_allowed() {
        let bind = parse(
            json!({"Driver": "local", "DriverOpts": {"type": "none", "o": "bind", "device": "/proc"}}),
        );
        assert!(empty_policy().check_volume_create(&bind).is_err());
        let proc = parse(json!({"DriverOpts": {"type": "proc", "device": "proc"}}));
        assert!(empty_policy().check_volume_create(&proc).is_err());
        let foreign = parse(json!({"Driver": "some-plugin"}));
        assert!(empty_policy().check_volume_create(&foreign).is_err());
        let plain = parse(json!({"Name": "data"}));
        assert!(empty_policy().check_volume_create(&plain).is_ok());
        let tmpfs = parse(
            json!({"DriverOpts": {"type": "tmpfs", "device": "tmpfs", "o": "size=64m,uid=1000"}}),
        );
        assert!(empty_policy().check_volume_create(&tmpfs).is_ok());
    }

    #[test]
    fn duplicate_keys_are_rejected_before_value() {
        // Exact repeat with a trailing null: serde_json would collapse to null,
        // the daemon would keep true. We reject it outright.
        let raw = br#"{"Cmd":["sh"],"Privileged":true,"Privileged":null}"#;
        assert!(matches!(parse_strict(raw), Err(Reason::Malformed(_))));
        // Case-colliding keys.
        let raw2 = br#"{"Privileged":true,"privileged":false}"#;
        assert!(matches!(parse_strict(raw2), Err(Reason::Malformed(_))));
    }

    #[test]
    fn normalize_decodes_and_strips_version() {
        assert_eq!(
            normalize_path("/v1.51/containers/create").unwrap(),
            "/containers/create"
        );
        assert_eq!(
            normalize_path("/containers/%63reate").unwrap(),
            "/containers/create"
        );
        assert_eq!(
            normalize_path("/v1.51/containers/x/%73tart").unwrap(),
            "/containers/x/start"
        );
    }

    #[test]
    fn normalize_rejects_non_canonical() {
        assert!(normalize_path("/containers/%2e%2e/create").is_err());
        assert!(normalize_path("/containers//create").is_err());
        assert!(normalize_path("/containers/%2563reate").is_err()); // double-encoded %
    }

    #[test]
    fn classification_covers_encoded_and_plain() {
        assert_eq!(
            classify_post(&normalize_path("/containers/%63reate").unwrap()),
            Some(Route::ContainerCreate)
        );
        assert_eq!(
            classify_post(&normalize_path("/plugins/%70ull").unwrap()),
            Some(Route::PrivilegedManagement)
        );
        assert_eq!(
            classify_post(&normalize_path("/swarm/init").unwrap()),
            Some(Route::PrivilegedManagement)
        );
        assert!(matches!(
            classify_post("/containers/abc/start"),
            Some(Route::Remount { .. })
        ));
        assert!(matches!(
            classify_remount_read("/containers/abc/archive"),
            Some(Route::Remount { .. })
        ));
        assert_eq!(classify_post("/containers/json"), None);
    }

    #[test]
    fn bind_root_resolution_rejects_symlinked_ancestor() {
        let dir = tempfile::tempdir().unwrap();
        let repos = dir.path().join("repos");
        let worktree = repos.join("worktrees").join("repo").join("agent");
        std::fs::create_dir_all(&worktree).unwrap();
        std::fs::create_dir_all(repos.join("runtime").join("secret")).unwrap();

        let anchor = PinnedRoot::admit(&repos, false).unwrap();
        let root = BindRoot::new(anchor.clone(), PathBuf::from("worktrees/repo/agent"));
        let policy = Policy::new(vec![root], Vec::new());

        // A bind under the real worktree is allowed.
        let inside = worktree.join("data");
        std::fs::create_dir(&inside).unwrap();
        assert!(policy.check_source(inside.to_str().unwrap()).is_ok());

        // Swap the intermediate repo dir for a symlink into runtime/.
        std::fs::remove_dir_all(repos.join("worktrees").join("repo")).unwrap();
        std::os::unix::fs::symlink(repos.join("runtime"), repos.join("worktrees").join("repo"))
            .unwrap();
        let redirected = repos.join("worktrees").join("repo").join("agent"); // now resolves into runtime/ if followed
        std::fs::create_dir_all(&redirected).ok();
        assert!(
            policy.check_source(redirected.to_str().unwrap()).is_err(),
            "symlinked ancestor must void the root"
        );
    }

    #[test]
    fn socket_exception_is_allowed() {
        let dir = tempfile::tempdir().unwrap();
        let sock = dir.path().join("agent.sock");
        std::fs::write(&sock, b"").unwrap();
        let policy = Policy::new(Vec::new(), vec![sock.canonicalize().unwrap()]);
        assert!(policy.check_source(sock.to_str().unwrap()).is_ok());
    }

    #[test]
    fn missing_bind_source_is_denied() {
        assert!(empty_policy().check_source("/no/such/path").is_err());
    }
}
