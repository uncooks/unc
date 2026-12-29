/// The complete set of `errorType` tokens the runtime can emit. The control
/// plane's vocabulary must match this exactly.
pub const ERROR_TYPE_TOKENS: &[&str] = &[
    "overloaded",
    "rate_limited",
    "quota_exceeded",
    "auth_failure",
    "network",
    "context_exhausted",
    "insufficient_credits",
    "policy_refusal",
    "permission_prompt",
    "unknown",
];
