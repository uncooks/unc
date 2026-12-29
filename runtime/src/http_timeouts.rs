//! Outbound calls need named connect and total/read-idle bounds. Long-lived
//! streams have setup and read-idle policies, not a lifetime limit.
use std::time::Duration;

pub const HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
pub const HTTP_READ_TIMEOUT: Duration = Duration::from_secs(30);
pub const MCP_RPC_TIMEOUT: Duration = Duration::from_secs(120);

pub fn finite_client(total: Duration) -> Result<reqwest::Client, reqwest::Error> {
    streaming_builder(HTTP_READ_TIMEOUT).timeout(total).build()
}

/// For a request whose server sends nothing until it finishes (a synchronous
/// RPC such as opencode's `/summarize`): the read-idle bound is the total
/// bound, so the default read-idle timeout cannot cut it short.
pub fn silent_finite_client(total: Duration) -> Result<reqwest::Client, reqwest::Error> {
    silent_finite_client_builder(total).build()
}

pub(crate) fn silent_finite_client_builder(total: Duration) -> reqwest::ClientBuilder {
    streaming_builder(total).timeout(total)
}

pub fn streaming_client(read_idle: Duration) -> Result<reqwest::Client, reqwest::Error> {
    streaming_builder(read_idle).build()
}

fn streaming_builder(read_idle: Duration) -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .connect_timeout(HTTP_CONNECT_TIMEOUT)
        .read_timeout(read_idle)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builders_return_results_without_fallback() {
        assert!(finite_client(MCP_RPC_TIMEOUT).is_ok());
        assert!(silent_finite_client(MCP_RPC_TIMEOUT).is_ok());
        assert!(streaming_client(HTTP_READ_TIMEOUT).is_ok());
        // Exercise reqwest's builder-error path through the same builder chain.
        assert!(streaming_builder(HTTP_READ_TIMEOUT)
            .user_agent("invalid\nheader")
            .build()
            .is_err());
    }
}
