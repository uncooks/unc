//! Public-only HTTP transport with per-request DNS admission and socket pinning.
const PUBLIC_MCP_BODY_IDLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(900);

use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::PathBuf,
    time::Duration,
};

use axum::http::{HeaderMap, Method};
use futures_util::StreamExt;

pub const HEADER_DEADLINE: Duration = Duration::from_secs(10);
pub const METADATA_BODY_LIMIT: usize = 256 * 1024;
pub const REFRESH_BODY_LIMIT: usize = 256 * 1024;

#[derive(Debug, Clone, Default)]
pub struct PublicTransportOptions {
    /// Explicit operator override for local test upstreams.
    pub allow_private_upstreams: bool,
    pub ca_bundle: Option<PathBuf>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransportError {
    BlockedDestination,
    Deadline,
    Request,
    BodyLimit,
    Body,
    Certificate,
}
impl std::fmt::Display for TransportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::BlockedDestination => "MCP destination must be a public HTTP(S) endpoint",
            Self::Deadline => "MCP upstream deadline exceeded",
            Self::Request => "MCP upstream request failed",
            Self::BodyLimit => "MCP upstream body exceeds limit",
            Self::Body => "MCP upstream body failed",
            Self::Certificate => "MCP upstream CA bundle is invalid",
        })
    }
}
impl std::error::Error for TransportError {}

fn private_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    a == 0
        || a == 10
        || a == 127
        || a == 169 && b == 254
        || a == 172 && (16..=31).contains(&b)
        || a == 192 && (b == 168 || b == 0)
        || a == 100 && (64..=127).contains(&b)
        || a == 198 && (b == 18 || b == 19)
        || a == 198 && b == 51 && c == 100
        || a == 203 && b == 0 && c == 113
        || a == 192 && b == 88 && c == 99
        || a >= 224
}
/// Mirrors the control plane's public-address classification.
pub fn is_private_or_reserved(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => private_v4(ip),
        IpAddr::V6(ip) => {
            if let Some(v4) = ip.to_ipv4_mapped() {
                return private_v4(v4);
            }
            let [a, b, ..] = ip.segments();
            // 2000::/3 global unicast, excluding special-purpose and transition ranges.
            a & 0xe000 != 0x2000
                || a == 0x2001 && b & 0xfe00 == 0
                || a == 0x2001 && b == 0x0db8
                || a == 0x2002
                || a == 0x3fff && b & 0xf000 == 0
        }
    }
}

fn destination(value: &str) -> Result<url::Url, TransportError> {
    let canonical = crate::kbs::envelope::canonical_server_url(value)
        .map_err(|_| TransportError::BlockedDestination)?;
    url::Url::parse(&canonical).map_err(|_| TransportError::BlockedDestination)
}

fn admit_addresses(
    addresses: Vec<SocketAddr>,
    allow_private: bool,
) -> Result<Vec<SocketAddr>, TransportError> {
    if addresses.is_empty()
        || !allow_private
            && addresses
                .iter()
                .any(|address| is_private_or_reserved(address.ip()))
    {
        return Err(TransportError::BlockedDestination);
    }
    Ok(addresses)
}

impl PublicTransportOptions {
    /// The deadline ends at response headers. Streaming bodies have no total timeout.
    pub async fn request(
        &self,
        method: Method,
        url: &str,
        headers: HeaderMap,
        body: Option<Vec<u8>>,
    ) -> Result<reqwest::Response, TransportError> {
        tokio::time::timeout(HEADER_DEADLINE, async {
            let url = destination(url)?;
            let host = url
                .host_str()
                .ok_or(TransportError::BlockedDestination)?
                .trim_start_matches('[')
                .trim_end_matches(']');
            let port = url
                .port_or_known_default()
                .ok_or(TransportError::BlockedDestination)?;
            let addresses = if let Ok(ip) = host.parse::<IpAddr>() {
                vec![SocketAddr::new(ip, port)]
            } else {
                tokio::net::lookup_host((host, port))
                    .await
                    .map_err(|_| TransportError::Request)?
                    .collect()
            };
            let addresses = admit_addresses(addresses, self.allow_private_upstreams)?;
            // A fresh client prevents connection reuse across DNS admissions.
            let mut client = reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .resolve_to_addrs(host, &addresses)
                .connect_timeout(HEADER_DEADLINE)
                .read_timeout(PUBLIC_MCP_BODY_IDLE_TIMEOUT)
                .pool_max_idle_per_host(0);
            if let Some(path) = &self.ca_bundle {
                let pem = tokio::fs::read(path)
                    .await
                    .map_err(|_| TransportError::Certificate)?;
                let certificates = reqwest::Certificate::from_pem_bundle(&pem)
                    .map_err(|_| TransportError::Certificate)?;
                if certificates.is_empty() {
                    return Err(TransportError::Certificate);
                }
                for certificate in certificates {
                    client = client.add_root_certificate(certificate);
                }
            }
            let mut request = client
                .build()
                .map_err(|_| TransportError::Request)?
                .request(method, url.clone())
                .headers(headers);
            if let Some(body) = body {
                request = request.body(body);
            }
            let response = request.send().await.map_err(|_| TransportError::Request)?;
            if response.status().is_redirection() {
                return Err(TransportError::BlockedDestination);
            }
            Ok(response)
        })
        .await
        .map_err(|_| TransportError::Deadline)?
    }
}

/// Metadata and token replies are bounded separately from streaming MCP bodies.
pub async fn read_capped_body(
    response: reqwest::Response,
    limit: usize,
) -> Result<Vec<u8>, TransportError> {
    tokio::time::timeout(HEADER_DEADLINE, async {
        if response
            .content_length()
            .is_some_and(|length| length > limit as u64)
        {
            return Err(TransportError::BodyLimit);
        }
        let mut body = Vec::new();
        let mut stream = response.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|_| TransportError::Body)?;
            if chunk.len() > limit.saturating_sub(body.len()) {
                return Err(TransportError::BodyLimit);
            }
            body.extend_from_slice(&chunk);
        }
        Ok(body)
    })
    .await
    .map_err(|_| TransportError::Deadline)?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn public_address_classification_matches_control_plane() {
        for ip in [
            "0.1.2.3",
            "10.1.1.1",
            "127.0.0.1",
            "169.254.169.254",
            "172.31.1.1",
            "192.168.0.1",
            "192.0.2.1",
            "100.64.0.1",
            "198.18.0.1",
            "198.51.100.1",
            "203.0.113.1",
            "192.88.99.1",
            "224.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "fc00::1",
            "fe80::1",
            "ff02::1",
            "2001::1",
            "2001:db8::1",
            "2002::1",
            "3fff::1",
            "::ffff:169.254.169.254",
            "::ffff:a9fe:a9fe",
        ] {
            assert!(is_private_or_reserved(ip.parse().unwrap()), "{ip}");
        }
        for ip in [
            "1.1.1.1",
            "8.8.8.8",
            "172.32.0.1",
            "2606:4700:4700::1111",
            "::ffff:8.8.8.8",
        ] {
            assert!(!is_private_or_reserved(ip.parse().unwrap()), "{ip}");
        }
        assert!(admit_addresses(
            vec![
                "8.8.8.8:443".parse().unwrap(),
                "127.0.0.1:443".parse().unwrap()
            ],
            false
        )
        .is_err());
        assert!(admit_addresses(vec![], true).is_err());
    }
    #[tokio::test]
    async fn refuses_private_hosts_invalid_urls_redirects_and_large_bodies() {
        let transport = PublicTransportOptions::default();
        for url in [
            "http://127.0.0.1/",
            "http://[::ffff:7f00:1]/",
            "http://localhost/",
            "file:///tmp/a",
            "https://user:pass@example.com/",
        ] {
            assert!(
                transport
                    .request(Method::GET, url, HeaderMap::new(), None)
                    .await
                    .is_err(),
                "{url}"
            );
        }
        let app = axum::Router::new()
            .route(
                "/redirect",
                axum::routing::get(|| async { axum::response::Redirect::temporary("/body") }),
            )
            .route("/body", axum::routing::get(|| async { "body" }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let transport = PublicTransportOptions {
            allow_private_upstreams: true,
            ..Default::default()
        };
        assert_eq!(
            transport
                .request(
                    Method::GET,
                    &format!("http://{address}/redirect"),
                    HeaderMap::new(),
                    None
                )
                .await
                .unwrap_err(),
            TransportError::BlockedDestination
        );
        let response = transport
            .request(
                Method::GET,
                &format!("http://{address}/body"),
                HeaderMap::new(),
                None,
            )
            .await
            .unwrap();
        assert_eq!(
            read_capped_body(response, 3).await.unwrap_err(),
            TransportError::BodyLimit
        );
        server.abort();
    }
}
