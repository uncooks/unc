#[derive(Debug, Clone, Copy, Default, clap::ValueEnum)]
pub enum AttestationMode {
    #[default]
    Software,
}
