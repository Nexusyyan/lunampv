use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use crate::error::{PluginError, PluginResult};
use crate::manifest::validate_plugin_id;

const KEYCHAIN_SERVICE_PREFIX: &str = "io.nexusyyan.lunampv.plugin.";
const MAX_ACCOUNT_LEN: usize = 128;

/// Abstraction over OS credential stores allowing deterministic in-memory mocking in tests.
pub trait KeychainBackend: Send + Sync {
    fn set(&self, service: &str, account: &str, secret: &str) -> PluginResult<()>;
    fn get(&self, service: &str, account: &str) -> PluginResult<Option<String>>;
    fn delete(&self, service: &str, account: &str) -> PluginResult<()>;
}

/// Native OS keychain backend powered by `keyring` (`apple-native` on macOS, `windows-native` on Windows).
pub struct OsKeychainBackend;

impl KeychainBackend for OsKeychainBackend {
    fn set(&self, service: &str, account: &str, secret: &str) -> PluginResult<()> {
        let entry = keyring::Entry::new(service, account)
            .map_err(|e| PluginError::Keychain(format!("failed to initialize keychain entry: {e}")))?;
        entry
            .set_password(secret)
            .map_err(|e| PluginError::Keychain(format!("failed to store keychain secret: {e}")))
    }

    fn get(&self, service: &str, account: &str) -> PluginResult<Option<String>> {
        let entry = keyring::Entry::new(service, account)
            .map_err(|e| PluginError::Keychain(format!("failed to initialize keychain entry: {e}")))?;
        match entry.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(PluginError::Keychain(format!(
                "failed to read keychain secret: {e}"
            ))),
        }
    }

    fn delete(&self, service: &str, account: &str) -> PluginResult<()> {
        let entry = keyring::Entry::new(service, account)
            .map_err(|e| PluginError::Keychain(format!("failed to initialize keychain entry: {e}")))?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(PluginError::Keychain(format!(
                "failed to delete keychain secret: {e}"
            ))),
        }
    }
}

/// Deterministic in-memory backend for unit tests and headless CI environments.
#[derive(Default)]
pub struct MemoryKeychainBackend {
    entries: Mutex<HashMap<(String, String), String>>,
}

impl KeychainBackend for MemoryKeychainBackend {
    fn set(&self, service: &str, account: &str, secret: &str) -> PluginResult<()> {
        let mut guard = self
            .entries
            .lock()
            .map_err(|_| PluginError::Keychain("memory keychain lock poisoned".into()))?;
        guard.insert((service.to_string(), account.to_string()), secret.to_string());
        Ok(())
    }

    fn get(&self, service: &str, account: &str) -> PluginResult<Option<String>> {
        let guard = self
            .entries
            .lock()
            .map_err(|_| PluginError::Keychain("memory keychain lock poisoned".into()))?;
        Ok(guard.get(&(service.to_string(), account.to_string())).cloned())
    }

    fn delete(&self, service: &str, account: &str) -> PluginResult<()> {
        let mut guard = self
            .entries
            .lock()
            .map_err(|_| PluginError::Keychain("memory keychain lock poisoned".into()))?;
        guard.remove(&(service.to_string(), account.to_string()));
        Ok(())
    }
}

/// Plugin-scoped keychain facade using service `io.nexusyyan.lunampv.plugin.<plugin_id>`.
#[derive(Clone)]
pub struct PluginKeychain {
    backend: Arc<dyn KeychainBackend>,
}

impl PluginKeychain {
    /// Creates a keychain facade backed by the native OS credential store.
    pub fn new_os() -> Self {
        Self {
            backend: Arc::new(OsKeychainBackend),
        }
    }

    /// Creates a keychain facade backed by an in-memory map (for unit tests).
    pub fn new_memory() -> Self {
        Self {
            backend: Arc::new(MemoryKeychainBackend::default()),
        }
    }

    /// Creates a keychain facade with a custom backend implementation.
    pub fn with_backend(backend: Arc<dyn KeychainBackend>) -> Self {
        Self { backend }
    }

    /// Formats the canonical keychain service identifier for a plugin.
    pub fn service_name(plugin_id: &str) -> PluginResult<String> {
        validate_plugin_id(plugin_id)?;
        Ok(format!("{KEYCHAIN_SERVICE_PREFIX}{plugin_id}"))
    }

    pub fn set(&self, plugin_id: &str, account: &str, secret: &str) -> PluginResult<()> {
        let service = Self::service_name(plugin_id)?;
        validate_account(account)?;
        self.backend.set(&service, account, secret)
    }

    pub fn get(&self, plugin_id: &str, account: &str) -> PluginResult<Option<String>> {
        let service = Self::service_name(plugin_id)?;
        validate_account(account)?;
        self.backend.get(&service, account)
    }

    pub fn delete(&self, plugin_id: &str, account: &str) -> PluginResult<()> {
        let service = Self::service_name(plugin_id)?;
        validate_account(account)?;
        self.backend.delete(&service, account)
    }
}

fn validate_account(account: &str) -> PluginResult<()> {
    if account.is_empty() || account.len() > MAX_ACCOUNT_LEN {
        return Err(PluginError::Keychain(format!(
            "account name length must be 1..={MAX_ACCOUNT_LEN}"
        )));
    }
    if account.contains('\0') || account.contains('\n') || account.contains('\r') {
        return Err(PluginError::Keychain(
            "account name contains disallowed control characters".into(),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_keychain_isolates_plugins_by_service() {
        let kc = PluginKeychain::new_memory();
        assert_eq!(
            PluginKeychain::service_name("online-danmaku").expect("svc"),
            "io.nexusyyan.lunampv.plugin.online-danmaku"
        );

        kc.set("online-danmaku", "bilibili_cookies", "SESSDATA=abc")
            .expect("set");
        assert_eq!(
            kc.get("online-danmaku", "bilibili_cookies").expect("get"),
            Some("SESSDATA=abc".into())
        );
        assert_eq!(
            kc.get("watch-together", "bilibili_cookies").expect("get"),
            None
        );

        kc.delete("online-danmaku", "bilibili_cookies")
            .expect("delete");
        assert_eq!(
            kc.get("online-danmaku", "bilibili_cookies").expect("get"),
            None
        );
        // Deleting missing entry is idempotent.
        kc.delete("online-danmaku", "bilibili_cookies")
            .expect("idempotent delete");
    }

    #[test]
    fn rejects_invalid_plugin_id_and_account() {
        let kc = PluginKeychain::new_memory();
        assert!(kc.set("../bad", "acct", "val").is_err());
        assert!(kc.set("online-danmaku", "", "val").is_err());
        assert!(kc.set("online-danmaku", "bad\nline", "val").is_err());
    }
}
