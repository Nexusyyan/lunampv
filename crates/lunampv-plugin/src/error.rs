use thiserror::Error;

/// Unified error type for the LunaMPV plugin host and capability bridges.
#[derive(Debug, Error)]
pub enum PluginError {
    #[error("plugin not found: {0}")]
    NotFound(String),

    #[error("invalid plugin id: {0}")]
    InvalidId(String),

    #[error("invalid plugin manifest: {0}")]
    InvalidManifest(String),

    #[error("path violation denied: {0}")]
    PathViolation(String),

    #[error("permission denied for plugin '{plugin_id}' ({capability}): {reason}")]
    PermissionDenied {
        plugin_id: String,
        capability: String,
        reason: String,
    },

    #[error("cannot uninstall built-in plugin: {0}")]
    CannotUninstallBuiltin(String),

    #[error("archive error: {0}")]
    Archive(String),

    #[error("keychain error: {0}")]
    Keychain(String),

    #[error("subprocess error: {0}")]
    Subprocess(String),

    #[error("http error: {0}")]
    Http(String),

    #[error("websocket error: {0}")]
    WebSocket(String),

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
}

pub type PluginResult<T> = Result<T, PluginError>;
