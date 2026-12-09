//! Linux guest PID 1: root setup, signal forwarding and child reaping.
#[cfg(target_os = "linux")]
fn main() {
    unc_runtime::init::run()
}
#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!("unc-init: only supported on Linux");
    std::process::exit(2);
}
