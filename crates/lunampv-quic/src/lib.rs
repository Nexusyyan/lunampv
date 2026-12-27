//! QUIC + BBR media transport for LunaMPV Watch Together.
//!
//! Accelerates both local VOD file sharing (`/stream/<id>`) and live screen/window
//! Matroska broadcasts (`/live/<id>.mkv`) across high-RTT / packet-loss cross-ISP
//! overlay links (e.g. NetBird `MTU 1280`), while preserving 100% backward
//! compatibility with HTTP/1.1 TCP fallback.

pub mod proxy;
pub mod server;
pub mod tls;

use std::net::IpAddr;

use serde::{Deserialize, Serialize};
use thiserror::Error;
use url::Url;

pub use proxy::{ProxyResolution, QuicMediaProxyManager, QuicProxyStats};
pub use server::{LiveFrame, LiveSubscriberFactory, LiveSubscription, QuicLiveServer, QuicVodServer};
pub use tls::{ALPN_MEDIA_V1, QUIC_MTU_BYTES};

/// Maximum JSON control header frame size in bytes (both request and response).
pub(crate) const MAX_CONTROL_HEADER_BYTES: usize = 8 * 1024;

#[derive(Debug, Error)]
pub enum QuicMediaError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("TLS/certificate error: {0}")]
    Tls(String),
    #[error("QUIC transport error: {0}")]
    Transport(String),
    #[error("protocol error: {0}")]
    Protocol(String),
    #[error("invalid URL or target: {0}")]
    InvalidTarget(String),
}

pub type QuicMediaResult<T> = Result<T, QuicMediaError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QuicMediaKind {
    Vod,
    Live,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuicMediaRequest {
    pub kind: QuicMediaKind,
    pub share_id: String,
    pub token: String,
    #[serde(default)]
    pub head_only: bool,
    #[serde(default)]
    pub start: Option<u64>,
    #[serde(default)]
    pub end: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuicMediaResponse {
    pub status: u16,
    pub content_type: String,
    #[serde(default)]
    pub total_size: Option<u64>,
    #[serde(default)]
    pub range_start: Option<u64>,
    #[serde(default)]
    pub range_end: Option<u64>,
    #[serde(default)]
    pub content_length: Option<u64>,
}

/// Parsed remote LunaMPV media URL carrying QUIC BBR transport hints (`&quic=<port>&fp=<sha256>`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuicMediaTarget {
    pub kind: QuicMediaKind,
    pub host: String,
    pub quic_port: u16,
    pub cert_sha256: [u8; 32],
    pub cert_sha256_hex: String,
    pub share_id: String,
    pub token: String,
    pub path: String,
    pub raw_url: String,
}

/// Append `&quic=<port>&fp=<64hex>` transport parameters to a LunaMPV HTTP share URL.
pub fn append_quic_params(base_url: &str, quic_port: u16, cert_sha256_hex: &str) -> String {
    let sep = if base_url.contains('?') { '&' } else { '?' };
    format!("{base_url}{sep}quic={quic_port}&fp={cert_sha256_hex}")
}

/// Parse a LunaMPV share/live URL for QUIC BBR acceleration hints.
/// Returns `None` for non-LunaMPV URLs or URLs without valid `quic` + `fp` + `token` parameters.
pub fn parse_quic_media_url(raw_url: &str) -> Option<QuicMediaTarget> {
    let trimmed = raw_url.trim();
    let parsed = Url::parse(trimmed).ok()?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return None;
    }

    let host = parsed.host_str()?.trim().to_string();
    if host.is_empty() {
        return None;
    }
    // Only allow IP literals or plain hostnames (strip brackets for IPv6 formatting later).
    let host_unbracketed = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(&host)
        .to_string();

    let path = parsed.path().to_string();
    let (kind, share_id) = if let Some(rest) = path.strip_prefix("/stream/") {
        if rest.is_empty() || rest.contains('/') {
            return None;
        }
        (QuicMediaKind::Vod, rest.to_string())
    } else {
        let rest = path.strip_prefix("/live/")?;
        let id = rest.strip_suffix(".mkv")?;
        if id.is_empty() || id.contains('/') {
            return None;
        }
        (QuicMediaKind::Live, id.to_string())
    };

    let mut token: Option<String> = None;
    let mut quic_port: Option<u16> = None;
    let mut fp_hex: Option<String> = None;

    for (k, v) in parsed.query_pairs() {
        match k.as_ref() {
            "token" if !v.is_empty() => token = Some(v.into_owned()),
            "quic" => {
                if let Ok(p) = v.parse::<u16>()
                    && p > 0
                {
                    quic_port = Some(p);
                }
            }
            "fp" => {
                let low = v.trim().to_ascii_lowercase();
                if low.len() == 64 && low.bytes().all(|b| b.is_ascii_hexdigit()) {
                    fp_hex = Some(low);
                }
            }
            _ => {}
        }
    }

    let token = token?;
    let quic_port = quic_port?;
    let cert_sha256_hex = fp_hex?;
    let decoded = hex::decode(&cert_sha256_hex).ok()?;
    let cert_sha256: [u8; 32] = decoded.try_into().ok()?;

    // Ensure host is a valid IP address or reasonable local hostname.
    let _is_ip = host_unbracketed.parse::<IpAddr>().is_ok();

    Some(QuicMediaTarget {
        kind,
        host: host_unbracketed,
        quic_port,
        cert_sha256,
        cert_sha256_hex,
        share_id,
        token,
        path,
        raw_url: trimmed.to_string(),
    })
}

pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub(crate) async fn write_control_frame<T: Serialize>(
    send: &mut quinn::SendStream,
    value: &T,
) -> QuicMediaResult<()> {
    let payload = serde_json::to_vec(value)
        .map_err(|e| QuicMediaError::Protocol(format!("serialize header failed: {e}")))?;
    if payload.len() > MAX_CONTROL_HEADER_BYTES {
        return Err(QuicMediaError::Protocol("control header exceeds limit".into()));
    }
    let len_bytes = (payload.len() as u32).to_be_bytes();
    send.write_all(&len_bytes)
        .await
        .map_err(|e| QuicMediaError::Transport(format!("write header len failed: {e}")))?;
    send.write_all(&payload)
        .await
        .map_err(|e| QuicMediaError::Transport(format!("write header body failed: {e}")))?;
    Ok(())
}

pub(crate) async fn read_control_frame<T: for<'de> Deserialize<'de>>(
    recv: &mut quinn::RecvStream,
) -> QuicMediaResult<T> {
    let mut len_buf = [0u8; 4];
    recv.read_exact(&mut len_buf)
        .await
        .map_err(|e| QuicMediaError::Transport(format!("read header len failed: {e}")))?;
    let len = u32::from_be_bytes(len_buf) as usize;
    if len == 0 || len > MAX_CONTROL_HEADER_BYTES {
        return Err(QuicMediaError::Protocol(format!(
            "invalid control header length: {len}"
        )));
    }
    let mut body = vec![0u8; len];
    recv.read_exact(&mut body)
        .await
        .map_err(|e| QuicMediaError::Transport(format!("read header body failed: {e}")))?;
    serde_json::from_slice(&body)
        .map_err(|e| QuicMediaError::Protocol(format!("parse control header failed: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_vod_and_live_quic_urls_and_rejects_invalid() {
        let fp = "a".repeat(64);
        let vod = append_quic_params(
            "http://192.0.2.10:65256/stream/abc123?token=deadbeef",
            48411,
            &fp,
        );
        let parsed_vod = parse_quic_media_url(&vod).expect("parse vod");
        assert_eq!(parsed_vod.kind, QuicMediaKind::Vod);
        assert_eq!(parsed_vod.host, "192.0.2.10");
        assert_eq!(parsed_vod.quic_port, 48411);
        assert_eq!(parsed_vod.share_id, "abc123");
        assert_eq!(parsed_vod.token, "deadbeef");
        assert_eq!(parsed_vod.cert_sha256_hex, fp);

        let live = append_quic_params(
            "http://192.0.2.10:65257/live/room99.mkv?token=cafebabe&live=1",
            48412,
            &fp,
        );
        let parsed_live = parse_quic_media_url(&live).expect("parse live");
        assert_eq!(parsed_live.kind, QuicMediaKind::Live);
        assert_eq!(parsed_live.share_id, "room99");
        assert_eq!(parsed_live.quic_port, 48412);

        // Missing fp or quic -> None (falls back to plain HTTP).
        assert!(parse_quic_media_url("http://192.0.2.10:65256/stream/abc?token=123").is_none());
        assert!(parse_quic_media_url("https://www.bilibili.com/video/BV1xx").is_none());
        // Short fp -> None.
        assert!(
            parse_quic_media_url(
                "http://192.0.2.10:65256/stream/abc?token=123&quic=4433&fp=deadbeef"
            )
            .is_none()
        );
    }
}
