//! Bound individual WebSocket writes and shutdown without capping stream lifetimes.

use std::future::Future;
use std::time::Duration;

use futures_util::{Sink, SinkExt};
use tokio_tungstenite::tungstenite::{Error, Message};

pub const WS_WRITE_TIMEOUT: Duration = Duration::from_secs(10);
pub const WS_CLOSE_TIMEOUT: Duration = Duration::from_secs(2);

/// Bound a transport operation while preserving its normal error path.
pub async fn bounded<T>(
    name: &str,
    deadline: Duration,
    operation: impl Future<Output = Result<T, Error>>,
) -> Result<T, Error> {
    tokio::time::timeout(deadline, operation)
        .await
        .unwrap_or_else(|_| {
            let message = format!("{name} timed out after {deadline:?}");
            tracing::warn!("{message}");
            Err(Error::Io(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                message,
            )))
        })
}

pub async fn send_bounded<S>(sink: &mut S, message: Message, name: &str) -> Result<(), Error>
where
    S: Sink<Message, Error = Error> + Unpin,
{
    bounded(name, WS_WRITE_TIMEOUT, sink.send(message)).await
}

pub async fn flush_bounded<S>(sink: &mut S, name: &str) -> Result<(), Error>
where
    S: Sink<Message, Error = Error> + Unpin,
{
    bounded(name, WS_WRITE_TIMEOUT, sink.flush()).await
}

pub async fn close_bounded<S>(sink: &mut S, name: &str) -> Result<(), Error>
where
    S: Sink<Message, Error = Error> + Unpin,
{
    bounded(name, WS_CLOSE_TIMEOUT, sink.close()).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::pin::Pin;
    use std::task::{Context, Poll};

    struct StalledSink {
        ready: bool,
    }

    impl Sink<Message> for StalledSink {
        type Error = Error;

        fn poll_ready(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Error>> {
            if self.ready {
                Poll::Ready(Ok(()))
            } else {
                Poll::Pending
            }
        }

        fn start_send(self: Pin<&mut Self>, _: Message) -> Result<(), Error> {
            Ok(())
        }

        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Error>> {
            Poll::Pending
        }

        fn poll_close(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Error>> {
            Poll::Pending
        }
    }

    fn assert_timeout(error: Error, name: &str) {
        assert!(error.to_string().contains(name));
        assert!(matches!(error, Error::Io(ref e) if e.kind() == std::io::ErrorKind::TimedOut));
    }

    #[tokio::test(start_paused = true)]
    async fn send_bounded_times_out_stalled_ready_and_flush() {
        for ready in [false, true] {
            let start = tokio::time::Instant::now();
            let error = send_bounded(
                &mut StalledSink { ready },
                Message::Ping(Vec::new().into()),
                "test send",
            )
            .await
            .unwrap_err();
            assert_timeout(error, "test send");
            assert_eq!(start.elapsed(), WS_WRITE_TIMEOUT);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn flush_and_close_bounded_time_out_stalled_sink() {
        let mut sink = StalledSink { ready: true };
        let start = tokio::time::Instant::now();
        assert_timeout(
            flush_bounded(&mut sink, "test flush").await.unwrap_err(),
            "test flush",
        );
        assert_eq!(start.elapsed(), WS_WRITE_TIMEOUT);
        let start = tokio::time::Instant::now();
        assert_timeout(
            close_bounded(&mut sink, "test close").await.unwrap_err(),
            "test close",
        );
        assert_eq!(start.elapsed(), WS_CLOSE_TIMEOUT);
    }
}
