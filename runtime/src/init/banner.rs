use super::Mode;

pub(super) struct Boot {
    pub warnings: Vec<String>,
    pub threads: Option<(u64, u64)>,
    pub conntrack: Option<[Option<u64>; 2]>,
    pub store: String,
    pub store_report: crate::kbs::bootstrap::StoreReport,
    pub account: Option<String>,
    pub attestation: &'static str,
    pub keys: &'static str,
    pub user: String,
    mode: Mode,
}
impl Boot {
    pub fn new(mode: Mode) -> Self {
        Self {
            mode,
            warnings: vec![],
            threads: None,
            conntrack: None,
            store: "none".into(),
            store_report: Default::default(),
            account: None,
            attestation: "-",
            keys: "none",
            user: "unc".into(),
        }
    }
    fn line(&self) -> String {
        let mode = self.mode.name();
        let threads = self
            .threads
            .map(|(t, n)| format!("{t}/{n}"))
            .unwrap_or_else(|| "unchanged".into());
        let conntrack = self
            .conntrack
            .map(|values| {
                values
                    .map(|value| value.map_or_else(|| "unknown".into(), |n| n.to_string()))
                    .join("/")
            })
            .unwrap_or_else(|| "unchanged".into());
        let account = self.account.as_deref().unwrap_or("-");
        format!(
            "unc-init: mode={mode} store={} account={account} attestation={} keys={} threads={threads} conntrack={conntrack} user={}",
            self.store, self.attestation, self.keys, self.user
        )
    }
    pub fn print(&self) {
        eprintln!("{}", self.line());
        for warning in &self.warnings {
            eprintln!("unc-init: warning: {warning}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn banner_reports_account_and_attestation() {
        let mut boot = Boot::new(Mode::Kata);
        boot.account = Some("fixture-account".into());
        for mode in ["software", "hardened"] {
            boot.attestation = mode;
            assert!(boot
                .line()
                .contains(&format!("account=fixture-account attestation={mode}")));
        }
    }
    #[test]
    fn banner_reports_actual_unknown_and_unchanged_budgets() {
        assert!(Boot::new(Mode::Plain)
            .line()
            .contains("conntrack=unchanged"));
        let mut boot = Boot::new(Mode::Kata);
        boot.conntrack = Some([Some(32768), Some(65536)]);
        assert!(boot.line().contains("conntrack=32768/65536"));
        boot.conntrack = Some([None, Some(3584)]);
        assert!(boot.line().contains("conntrack=unknown/3584"));
        boot.conntrack = Some([None, None]);
        assert!(boot.line().contains("conntrack=unknown/unknown"));
    }
}
