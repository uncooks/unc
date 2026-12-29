mod agent;
mod command;
mod config;
pub(crate) mod error;
mod guardrail;
mod operation_failure;
mod signal;

pub use agent::{
    AgentError, AgentErrorKind, AgentId, AgentRecord, AgentState, DeliveryDisposition,
    DeliveryDispositionEntry, FeedbackOption, FeedbackRequest, QuestionAnswer, QuestionOption,
    UserQuestion, WorkingActivity, MAX_DELIVERY_DISPOSITIONS,
};
pub use command::{
    AgentFile, BranchKeepSet, Command, ForkSource, GitConfig, LinkedRepo, OpencodeAuthOp,
    PreviewService, SessionResumePolicy, SpawnFile, TaskRefSource, UploadEntry, WorktreeKind,
};
pub use config::{
    ContinueInput, HarnessSettings, LegacyPark, LocalBranch, McpConfig, McpServerEntry, ModelEntry,
    ModelTier, ParkedSibling, SpawnConfig,
};
pub use error::{
    AdapterError, ErrorClass, PushExecution, PushExecutionMismatch, RuntimeError, SpawnError,
    WorktreeCliError, WorktreePaths,
};
pub use guardrail::{
    flatten_display_text, write_owned_atomic, CommandGuardrailLabel, CommandTokenPrefix,
    GuardrailPolicy, MAX_COMMAND_PREFIXES, MAX_COMMAND_TOKENS, MAX_COMMAND_TOKEN_BYTES,
    MAX_GUARDRAIL_NAME_CHARS, MAX_GUARDRAIL_REASON_CHARS,
};
pub(crate) use operation_failure::{
    captured_output_diagnostic, failure_diagnostic, failure_diagnostic_with_redactor,
    OPERATION_ERROR_BYTES,
};
pub use operation_failure::{
    RuntimeFailureCause, RuntimeFailureScope, RuntimeOperation, RuntimeOperationFailure,
};
pub(crate) use signal::{emission_time_ms, SignalEmission};
pub use signal::{
    DevServerFailurePhase, ExitReason, PlaywrightSession, ProjectionStreamClass, Signal,
    StampedSignal, StateStreamOrder, TokenUsage, ToolchainWaiter, ToolchainsInstallFinished,
    ToolchainsInstallStarted, UsageWindow,
};

pub type Result<T> = std::result::Result<T, RuntimeError>;

pub mod secret_ops;
pub use secret_ops::*;
