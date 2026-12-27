pub mod error;
pub mod fs_shaders;
pub mod http_fetch;
pub mod http_share;
pub mod keychain;
pub mod manifest;
pub mod registry;
pub mod storage;
pub mod subprocess;
pub mod ws_bridge;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::Value;

pub use error::{PluginError, PluginResult};
pub use fs_shaders::{ALLOWED_LOCAL_EXTENSIONS, LocalFileEntry, expand_tilde_path, list_local_files};
pub use http_fetch::{HttpFetchRequest, HttpFetchResponse, HttpFetcher};
pub use http_share::{HttpShareInfo, HttpShareManager, enumerate_share_ipv4s, mime_for_path};
pub use keychain::{
    FileKeychainBackend, KEYCHAIN_STORE_MODE_ENV, KeychainBackend, MemoryKeychainBackend,
    OsKeychainBackend, PluginKeychain, SECRETS_FILENAME, parse_codesign_has_stable_team_identity,
};
pub use manifest::{
    PluginCapability, PluginManifest, PluginSlot, SUPPORTED_API_VERSION, resolve_contained_path,
    validate_plugin_id, validate_relative_path,
};
pub use registry::{
    PermissionBroker, PluginInfo, PluginManager, PluginOrigin, PluginPersistedState, PluginRecord,
};
pub use storage::PluginStorage;
pub use subprocess::{ALLOWED_PROGRAMS, SubprocessOutput, SubprocessRunner, validate_program_name};
pub use ws_bridge::{WsEvent, WsManager};

/// Unified permission-enforcing plugin host facade for `src-tauri` managed state.
/// Every capability bridge call verifies `PermissionBroker::require_capability` first.
pub struct PluginHost {
    pub manager: PluginManager,
    pub storage: PluginStorage,
    pub keychain: PluginKeychain,
    pub subprocess: SubprocessRunner,
    pub http_share: HttpShareManager,
    pub ws: WsManager,
    pub http_fetch: HttpFetcher,
}

impl PluginHost {
    /// Initializes a full production `PluginHost` using the adaptive platform credential store
    /// (OS Keychain/Credential Manager when TeamID-signed or on Windows; strict `0600` file
    /// `<data_dir>/secrets.json` with one-time legacy migration on self-signed macOS builds).
    pub fn new(
        bundled_dirs: Vec<PathBuf>,
        data_dir: PathBuf,
        ws_event_sink: Arc<dyn Fn(WsEvent) + Send + Sync>,
    ) -> PluginResult<Self> {
        let keychain = PluginKeychain::for_data_dir(&data_dir);
        Self::with_keychain(bundled_dirs, data_dir, keychain, ws_event_sink)
    }

    /// Initializes a `PluginHost` with a caller-supplied keychain backend (e.g. `PluginKeychain::new_memory()`).
    pub fn with_keychain(
        bundled_dirs: Vec<PathBuf>,
        data_dir: PathBuf,
        keychain: PluginKeychain,
        ws_event_sink: Arc<dyn Fn(WsEvent) + Send + Sync>,
    ) -> PluginResult<Self> {
        let manager = PluginManager::new(bundled_dirs, data_dir.clone())?;
        let storage = PluginStorage::new(data_dir)?;
        Ok(Self {
            manager,
            storage,
            keychain,
            subprocess: SubprocessRunner::new(),
            http_share: HttpShareManager::new(),
            ws: WsManager::new(ws_event_sink),
            http_fetch: HttpFetcher::new(),
        })
    }

    pub fn require_capability(
        &self,
        plugin_id: &str,
        capability: PluginCapability,
    ) -> PluginResult<()> {
        self.manager.require_capability(plugin_id, capability)
    }

    /// Enables or disables a plugin, tearing down active WebSockets and HTTP shares when disabled.
    pub fn set_enabled(&self, plugin_id: &str, enabled: bool) -> PluginResult<PluginInfo> {
        let info = self.manager.set_enabled(plugin_id, enabled)?;
        if !enabled {
            self.ws.close_all_for_plugin(plugin_id);
            self.http_share.stop_all_for_plugin(plugin_id);
        }
        Ok(info)
    }

    /// Uninstalls a user plugin after closing its active connections and shares.
    pub fn uninstall(&self, plugin_id: &str) -> PluginResult<()> {
        self.ws.close_all_for_plugin(plugin_id);
        self.http_share.stop_all_for_plugin(plugin_id);
        self.manager.uninstall(plugin_id)
    }

    pub fn storage_get(&self, plugin_id: &str, key: &str) -> PluginResult<Option<Value>> {
        self.require_capability(plugin_id, PluginCapability::Storage)?;
        self.storage.get(plugin_id, key)
    }

    pub fn storage_set(&self, plugin_id: &str, key: &str, value: Value) -> PluginResult<()> {
        self.require_capability(plugin_id, PluginCapability::Storage)?;
        self.storage.set(plugin_id, key, value)
    }

    pub fn keychain_set(&self, plugin_id: &str, account: &str, secret: &str) -> PluginResult<()> {
        self.require_capability(plugin_id, PluginCapability::Keychain)?;
        self.keychain.set(plugin_id, account, secret)
    }

    pub fn keychain_get(&self, plugin_id: &str, account: &str) -> PluginResult<Option<String>> {
        self.require_capability(plugin_id, PluginCapability::Keychain)?;
        self.keychain.get(plugin_id, account)
    }

    pub fn keychain_delete(&self, plugin_id: &str, account: &str) -> PluginResult<()> {
        self.require_capability(plugin_id, PluginCapability::Keychain)?;
        self.keychain.delete(plugin_id, account)
    }

    pub async fn subprocess_run(
        &self,
        plugin_id: &str,
        program: &str,
        args: &[String],
        timeout_ms: Option<u64>,
    ) -> PluginResult<SubprocessOutput> {
        self.require_capability(plugin_id, PluginCapability::Subprocess)?;
        self.subprocess.run(program, args, timeout_ms).await
    }

    pub async fn http_share_start(
        &self,
        plugin_id: &str,
        file_path: &Path,
        bind_addr: Option<&str>,
    ) -> PluginResult<HttpShareInfo> {
        self.require_capability(plugin_id, PluginCapability::HttpRangeShare)?;
        self.http_share.start(plugin_id, file_path, bind_addr).await
    }

    pub fn http_share_stop(&self, plugin_id: &str, share_id: &str) -> PluginResult<bool> {
        self.require_capability(plugin_id, PluginCapability::HttpRangeShare)?;
        self.http_share.stop(Some(plugin_id), share_id)
    }

    pub async fn ws_connect(
        &self,
        plugin_id: &str,
        conn_id: &str,
        url: &str,
    ) -> PluginResult<String> {
        self.require_capability(plugin_id, PluginCapability::Ws)?;
        self.ws.connect(plugin_id, conn_id, url).await
    }

    pub async fn ws_send(
        &self,
        plugin_id: &str,
        conn_id: &str,
        payload: String,
    ) -> PluginResult<()> {
        self.require_capability(plugin_id, PluginCapability::Ws)?;
        self.ws.send(plugin_id, conn_id, payload).await
    }

    pub async fn ws_close(&self, plugin_id: &str, conn_id: &str) -> PluginResult<bool> {
        self.require_capability(plugin_id, PluginCapability::Ws)?;
        self.ws.close(plugin_id, conn_id).await
    }

    pub async fn http_fetch(
        &self,
        plugin_id: &str,
        req: &HttpFetchRequest,
    ) -> PluginResult<HttpFetchResponse> {
        self.require_capability(plugin_id, PluginCapability::HttpFetch)?;
        self.http_fetch.fetch(req).await
    }

    pub fn list_local_files(
        &self,
        plugin_id: &str,
        dir: &str,
        extensions: Option<&[String]>,
    ) -> PluginResult<Vec<LocalFileEntry>> {
        self.require_capability(plugin_id, PluginCapability::FsReadShaders)?;
        list_local_files(dir, extensions)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn plugin_host_enforces_capabilities_end_to_end() {
        let tmp = TempDir::new().expect("tempdir");
        let bundled = tmp.path().join("bundled");
        let data = tmp.path().join("data");
        let pdir = bundled.join("demo-plugin");
        std::fs::create_dir_all(&pdir).expect("mkdir");
        std::fs::write(
            pdir.join("plugin.json"),
            r#"{
                "id": "demo-plugin",
                "name": "Demo",
                "version": "0.1.0",
                "apiVersion": "1.0",
                "entry": "index.js",
                "slots": ["settings-tab"],
                "capabilities": ["storage", "keychain"]
            }"#,
        )
        .expect("write manifest");
        std::fs::write(pdir.join("index.js"), "export function activate() {}").expect("write js");

        let host = PluginHost::with_keychain(
            vec![bundled],
            data,
            PluginKeychain::new_memory(),
            Arc::new(|_| {}),
        )
        .expect("host init");

        // Granted capabilities succeed.
        host.storage_set("demo-plugin", "k", serde_json::json!(42))
            .expect("storage set");
        assert_eq!(
            host.storage_get("demo-plugin", "k").expect("storage get"),
            Some(serde_json::json!(42))
        );
        host.keychain_set("demo-plugin", "tok", "secret")
            .expect("keychain set");
        assert_eq!(
            host.keychain_get("demo-plugin", "tok").expect("keychain get"),
            Some("secret".into())
        );

        // Undeclared capability denied.
        assert!(matches!(
            host.list_local_files("demo-plugin", ".", None),
            Err(PluginError::PermissionDenied { .. })
        ));

        // Disabling plugin denies previously allowed capabilities.
        host.set_enabled("demo-plugin", false).expect("disable");
        assert!(matches!(
            host.storage_get("demo-plugin", "k"),
            Err(PluginError::PermissionDenied { .. })
        ));
    }
}
