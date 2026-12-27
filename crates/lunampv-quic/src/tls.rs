//! Ephemeral TLS 1.3 + SHA-256 certificate pinning + QUIC BBR transport configuration.

use std::sync::Arc;
use std::time::Duration;

use quinn::congestion::BbrConfig;
use quinn::crypto::rustls::{QuicClientConfig, QuicServerConfig};
use quinn::{ClientConfig, ServerConfig, TransportConfig, VarInt};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, Error as RustlsError, SignatureScheme};
use sha2::{Digest, Sha256};

use crate::{QuicMediaError, QuicMediaResult, constant_time_eq};

/// ALPN identifier for LunaMPV QUIC media streaming protocol v1.
pub const ALPN_MEDIA_V1: &[u8] = b"lunampv-media/1";

/// Hard-capped QUIC payload MTU tuned for overlay VPNs (NetBird/WireGuard `MTU 1280`).
/// Leaves 80 bytes for outer IPv4/UDP/WireGuard overhead without fragmentation.
pub const QUIC_MTU_BYTES: u16 = 1200;

const STREAM_RECV_WINDOW_BYTES: u32 = 8 * 1024 * 1024;
const CONN_RECV_WINDOW_BYTES: u32 = 32 * 1024 * 1024;
const CONN_SEND_WINDOW_BYTES: u64 = 32 * 1024 * 1024;
const MAX_CONCURRENT_BIDI_STREAMS: u32 = 64;
const KEEP_ALIVE_INTERVAL_SECS: u64 = 5;
const MAX_IDLE_TIMEOUT_SECS: u64 = 30;

/// Generated ephemeral self-signed identity for a single QUIC share/broadcast session.
pub struct EphemeralIdentity {
    pub cert_chain: Vec<CertificateDer<'static>>,
    pub key_der: PrivateKeyDer<'static>,
    pub cert_sha256_hex: String,
}

/// Generate a fresh in-memory self-signed X.509 certificate and its SHA-256 hex fingerprint.
pub fn generate_ephemeral_identity() -> QuicMediaResult<EphemeralIdentity> {
    let certified = rcgen::generate_simple_self_signed(vec!["lunampv.local".to_string()])
        .map_err(|e| QuicMediaError::Tls(format!("rcgen self-signed cert failed: {e}")))?;

    let cert_bytes = certified.cert.der().to_vec();
    let digest = Sha256::digest(&cert_bytes);
    let cert_sha256_hex = hex::encode(digest);

    let cert_der = CertificateDer::from(cert_bytes);
    let key_der = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(
        certified.key_pair.serialize_der(),
    ));

    Ok(EphemeralIdentity {
        cert_chain: vec![cert_der],
        key_der,
        cert_sha256_hex,
    })
}

#[allow(deprecated)]
fn ring_crypto_provider() -> Arc<CryptoProvider> {
    // Use `ring` intentionally so macOS -> x86_64-pc-windows-msvc cross-compilation via
    // cargo-xwin stays zero-CMake/zero-NASM while providing full TLS 1.3 security.
    Arc::new(rustls::crypto::ring::default_provider())
}

fn build_bbr_transport_config() -> QuicMediaResult<Arc<TransportConfig>> {
    let mut transport = TransportConfig::default();
    transport.congestion_controller_factory(Arc::new(BbrConfig::default()));
    // Lock MTU to 1200 and disable PMTUD probing so packets never fragment inside NetBird (MTU 1280).
    transport.initial_mtu(QUIC_MTU_BYTES);
    transport.min_mtu(QUIC_MTU_BYTES);
    transport.mtu_discovery_config(None);
    transport.stream_receive_window(VarInt::from_u32(STREAM_RECV_WINDOW_BYTES));
    transport.receive_window(VarInt::from_u32(CONN_RECV_WINDOW_BYTES));
    transport.send_window(CONN_SEND_WINDOW_BYTES);
    transport.max_concurrent_bidi_streams(VarInt::from_u32(MAX_CONCURRENT_BIDI_STREAMS));
    transport.max_concurrent_uni_streams(VarInt::from_u32(0));
    transport.keep_alive_interval(Some(Duration::from_secs(KEEP_ALIVE_INTERVAL_SECS)));
    let idle = Duration::from_secs(MAX_IDLE_TIMEOUT_SECS)
        .try_into()
        .map_err(|e| QuicMediaError::Transport(format!("invalid idle timeout: {e}")))?;
    transport.max_idle_timeout(Some(idle));
    Ok(Arc::new(transport))
}

/// Build a Quinn `ServerConfig` with TLS 1.3 (`ring`), BBR congestion control, and 1200-byte MTU.
pub fn build_server_config(identity: EphemeralIdentity) -> QuicMediaResult<(ServerConfig, String)> {
    let mut tls_cfg = rustls::ServerConfig::builder_with_provider(ring_crypto_provider())
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|e| QuicMediaError::Tls(format!("rustls server version setup failed: {e}")))?
        .with_no_client_auth()
        .with_single_cert(identity.cert_chain, identity.key_der)
        .map_err(|e| QuicMediaError::Tls(format!("rustls server cert setup failed: {e}")))?;
    tls_cfg.alpn_protocols = vec![ALPN_MEDIA_V1.to_vec()];
    tls_cfg.max_early_data_size = 0;

    let quic_crypto = QuicServerConfig::try_from(tls_cfg)
        .map_err(|e| QuicMediaError::Tls(format!("quinn server crypto config failed: {e}")))?;
    let mut server_cfg = ServerConfig::with_crypto(Arc::new(quic_crypto));
    server_cfg.transport_config(build_bbr_transport_config()?);
    Ok((server_cfg, identity.cert_sha256_hex))
}

/// Build a Quinn `ClientConfig` pinning the exact 32-byte SHA-256 certificate fingerprint.
pub fn build_client_config(expected_sha256: [u8; 32]) -> QuicMediaResult<ClientConfig> {
    let provider = ring_crypto_provider();
    let verifier = Arc::new(PinnedSha256CertVerifier {
        expected_sha256,
        provider: Arc::clone(&provider),
    });

    let mut tls_cfg = rustls::ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|e| QuicMediaError::Tls(format!("rustls client version setup failed: {e}")))?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();
    tls_cfg.alpn_protocols = vec![ALPN_MEDIA_V1.to_vec()];

    let quic_crypto = QuicClientConfig::try_from(tls_cfg)
        .map_err(|e| QuicMediaError::Tls(format!("quinn client crypto config failed: {e}")))?;
    let mut client_cfg = ClientConfig::new(Arc::new(quic_crypto));
    client_cfg.transport_config(build_bbr_transport_config()?);
    Ok(client_cfg)
}

#[derive(Debug)]
struct PinnedSha256CertVerifier {
    expected_sha256: [u8; 32],
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for PinnedSha256CertVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, RustlsError> {
        let actual = Sha256::digest(end_entity.as_ref());
        if constant_time_eq(actual.as_slice(), &self.expected_sha256) {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(RustlsError::General(
                "QUIC server certificate SHA-256 fingerprint mismatch".to_string(),
            ))
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}
