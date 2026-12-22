use thiserror::Error;

/// Unified error type for LunaMPV's cross-platform self-updater.
#[derive(Debug, Error)]
pub enum UpdaterError {
    #[error("update operation already in progress")]
    AlreadyInProgress,

    #[error("update cancelled by user")]
    Cancelled,

    #[error("in-app update unsupported: {0}")]
    UnsupportedEnvironment(String),

    #[error("invalid semver '{0}': {1}")]
    InvalidVersion(String, String),

    #[error("invalid or disallowed url: {0}")]
    InvalidUrl(String),

    #[error("network error: {0}")]
    Network(String),

    #[error("missing release asset: {0}")]
    MissingAsset(String),

    #[error("checksum verification failed: {0}")]
    ChecksumMismatch(String),

    #[error("unsafe or corrupt archive: {0}")]
    Archive(String),

    #[error("binary integrity validation failed: {0}")]
    InvalidBinary(String),

    #[error("atomic swap failed (rolled back={rolled_back}): {message}")]
    SwapFailed { message: String, rolled_back: bool },

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
}

pub type UpdaterResult<T> = Result<T, UpdaterError>;
