use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

use crate::error::{PluginError, PluginResult};
use crate::manifest::validate_plugin_id;

const KEYCHAIN_SERVICE_PREFIX: &str = "io.nexusyyan.lunampv.plugin.";
const MAX_ACCOUNT_LEN: usize = 128;

/// Optional override selecting the credential store backend (`"file"` or `"keyring"`).
pub const KEYCHAIN_STORE_MODE_ENV: &str = "LUNAMPV_KEYCHAIN_STORE";

/// Private `0600` local credential file under `<data_dir>` used by self-signed/ad-hoc macOS builds.
pub const SECRETS_FILENAME: &str = "secrets.json";

static TEMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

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

fn default_schema_version() -> u32 {
    1
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
struct PersistedSecretsFile {
    #[serde(default = "default_schema_version")]
    schema_version: u32,
    #[serde(default)]
    migrated_from_keychain: bool,
    #[serde(default)]
    entries: BTreeMap<String, BTreeMap<String, String>>,
}

/// Private `0600` local credential store (`<data_dir>/secrets.json`) with in-memory caching.
///
/// Used on ad-hoc and self-signed macOS builds (where `TeamIdentifier=not set` causes legacy
/// Login Keychain `partition_id` ACLs to bind to per-build `cdhash` and re-prompt on every
/// rebuild or self-update). Supports lazy one-time migration from legacy OS Keychain entries.
pub struct FileKeychainBackend {
    path: PathBuf,
    state: Mutex<PersistedSecretsFile>,
    legacy_fallback: Option<Arc<dyn KeychainBackend>>,
    check_macos_metadata_before_migrate: bool,
}

impl fmt::Debug for FileKeychainBackend {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let (migrated, entry_count) = self
            .state
            .lock()
            .map(|g| {
                let count: usize = g.entries.values().map(BTreeMap::len).sum();
                (g.migrated_from_keychain, count)
            })
            .unwrap_or((false, 0));
        f.debug_struct("FileKeychainBackend")
            .field("path", &self.path)
            .field("migrated_from_keychain", &migrated)
            .field("entry_count", &entry_count)
            .field("secrets", &"[REDACTED]")
            .finish()
    }
}

impl FileKeychainBackend {
    /// Opens (or initializes empty in-memory state for) a private credential file at `path`.
    /// Does not create the file on disk until a secret is written or one-time migration runs.
    pub fn open(
        path: impl Into<PathBuf>,
        legacy_fallback: Option<Arc<dyn KeychainBackend>>,
    ) -> Self {
        Self::open_with_metadata_probe(path, legacy_fallback, cfg!(target_os = "macos"))
    }

    fn open_with_metadata_probe(
        path: impl Into<PathBuf>,
        legacy_fallback: Option<Arc<dyn KeychainBackend>>,
        check_macos_metadata_before_migrate: bool,
    ) -> Self {
        let path = path.into();
        let loaded = load_secrets_file(&path).unwrap_or_default();
        Self {
            path,
            state: Mutex::new(loaded),
            legacy_fallback,
            check_macos_metadata_before_migrate,
        }
    }
}

impl KeychainBackend for FileKeychainBackend {
    fn set(&self, service: &str, account: &str, secret: &str) -> PluginResult<()> {
        let mut guard = self
            .state
            .lock()
            .map_err(|_| PluginError::Keychain("file keychain lock poisoned".into()))?;
        guard.schema_version = 1;
        guard.migrated_from_keychain = true;
        guard
            .entries
            .entry(service.to_string())
            .or_default()
            .insert(account.to_string(), secret.to_string());
        write_secrets_file_atomic(&self.path, &guard)
    }

    fn get(&self, service: &str, account: &str) -> PluginResult<Option<String>> {
        let mut guard = self
            .state
            .lock()
            .map_err(|_| PluginError::Keychain("file keychain lock poisoned".into()))?;
        if let Some(val) = guard
            .entries
            .get(service)
            .and_then(|accounts| accounts.get(account))
        {
            return Ok(Some(val.clone()));
        }

        if guard.migrated_from_keychain || self.path.exists() {
            return Ok(None);
        }

        let Some(ref legacy) = self.legacy_fallback else {
            return Ok(None);
        };

        // Lazy one-time migration from legacy OS Keychain. On macOS, probe non-prompting
        // metadata first so fresh installs never trigger a Keychain UI prompt.
        let should_read_legacy = if self.check_macos_metadata_before_migrate {
            macos_keychain_item_exists(service, account)
        } else {
            true
        };

        let migrated_value = if should_read_legacy {
            match legacy.get(service, account) {
                Ok(Some(secret)) if !secret.is_empty() => Some(secret),
                Ok(_) => None,
                Err(err) => {
                    tracing::warn!(
                        service = %service,
                        "legacy keychain migration skipped (will not re-prompt): {err}"
                    );
                    None
                }
            }
        } else {
            None
        };

        guard.schema_version = 1;
        guard.migrated_from_keychain = true;
        if let Some(ref secret) = migrated_value {
            guard
                .entries
                .entry(service.to_string())
                .or_default()
                .insert(account.to_string(), secret.clone());
        }
        // Persist migrated flag even if user declined the legacy prompt so future launches stay silent.
        let _ = write_secrets_file_atomic(&self.path, &guard);
        Ok(migrated_value)
    }

    fn delete(&self, service: &str, account: &str) -> PluginResult<()> {
        let mut guard = self
            .state
            .lock()
            .map_err(|_| PluginError::Keychain("file keychain lock poisoned".into()))?;
        let mut removed = false;
        if let Some(accounts) = guard.entries.get_mut(service) {
            removed = accounts.remove(account).is_some();
            if accounts.is_empty() {
                guard.entries.remove(service);
            }
        }
        if removed || self.path.exists() {
            guard.schema_version = 1;
            guard.migrated_from_keychain = true;
            write_secrets_file_atomic(&self.path, &guard)?;
        }
        Ok(())
    }
}

fn load_secrets_file(path: &Path) -> Option<PersistedSecretsFile> {
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str::<PersistedSecretsFile>(&raw).ok()
}

fn write_secrets_file_atomic(path: &Path, state: &PersistedSecretsFile) -> PluginResult<()> {
    if let Ok(meta) = fs::symlink_metadata(path)
        && meta.file_type().is_symlink()
    {
        return Err(PluginError::Keychain(
            "refusing to write credential store through a symlink".into(),
        ));
    }

    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent).map_err(|e| {
            PluginError::Keychain(format!("failed to create credential store directory: {e}"))
        })?;
    }

    let payload = serde_json::to_vec_pretty(state)
        .map_err(|e| PluginError::Keychain(format!("failed to serialize credential store: {e}")))?;
    let seq = TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(SECRETS_FILENAME);
    let tmp_path = path.with_file_name(format!("{file_name}.tmp.{}.{seq}", std::process::id()));

    let mut open_opts = fs::OpenOptions::new();
    open_opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open_opts.mode(0o600);
    }

    let write_res = (|| -> std::io::Result<()> {
        let mut file = open_opts.open(&tmp_path)?;
        file.write_all(&payload)?;
        file.sync_all()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600))?;
        }
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(PluginError::Keychain(format!(
            "failed to write credential store temp file: {err}"
        )));
    }

    if let Err(err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(PluginError::Keychain(format!(
            "failed to atomically replace credential store: {err}"
        )));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }

    Ok(())
}

/// Parses `codesign -dv --verbose=2` stderr to determine whether a macOS binary has a
/// stable Apple `TeamIdentifier` (needed for Login Keychain `partition_id` ACLs to survive
/// rebuilds without re-prompting on every CDHash change).
pub fn parse_codesign_has_stable_team_identity(stderr: &str) -> bool {
    let mut has_authority = false;
    let mut has_team_id = false;
    for line in stderr.lines() {
        let trimmed = line.trim();
        if trimmed.eq_ignore_ascii_case("Signature=adhoc") {
            return false;
        }
        if let Some(authority) = trimmed.strip_prefix("Authority=")
            && !authority.trim().is_empty()
        {
            has_authority = true;
        }
        if let Some(team_id) = trimmed.strip_prefix("TeamIdentifier=") {
            let team = team_id.trim();
            if !team.is_empty() && !team.eq_ignore_ascii_case("not set") {
                has_team_id = true;
            }
        }
    }
    has_authority && has_team_id
}

#[cfg(target_os = "macos")]
fn current_exe_has_stable_team_identity() -> bool {
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    let Ok(output) = std::process::Command::new("/usr/bin/codesign")
        .args(["-dv", "--verbose=2"])
        .arg(&exe)
        .stdin(std::process::Stdio::null())
        .output()
    else {
        return false;
    };
    if !output.status.success() {
        return false;
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    parse_codesign_has_stable_team_identity(&stderr)
}

#[cfg(target_os = "macos")]
fn macos_keychain_item_exists(service: &str, account: &str) -> bool {
    // Metadata-only lookup (never passes `-w`), so macOS never triggers a password prompt.
    std::process::Command::new("/usr/bin/security")
        .args(["find-generic-password", "-s", service, "-a", account])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

#[cfg(not(target_os = "macos"))]
fn macos_keychain_item_exists(_service: &str, _account: &str) -> bool {
    false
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
    /// Creates a keychain facade backed unconditionally by the native OS credential store.
    pub fn new_os() -> Self {
        Self {
            backend: Arc::new(OsKeychainBackend),
        }
    }

    /// Selects the optimal credential store for the current platform and code-signing mode:
    /// - Windows, Linux, and Apple TeamIdentifier-signed macOS builds use the native OS store.
    /// - Self-signed and ad-hoc macOS builds use a strict `0600` file (`<data_dir>/secrets.json`)
    ///   with lazy one-time migration from legacy macOS Login Keychain entries.
    pub fn for_data_dir(data_dir: &Path) -> Self {
        if let Ok(mode) = std::env::var(KEYCHAIN_STORE_MODE_ENV) {
            match mode.trim().to_ascii_lowercase().as_str() {
                "file" => {
                    return Self::with_backend(Arc::new(FileKeychainBackend::open(
                        data_dir.join(SECRETS_FILENAME),
                        None,
                    )));
                }
                "keyring" | "os" => {
                    return Self::new_os();
                }
                _ => {}
            }
        }

        #[cfg(target_os = "macos")]
        {
            if !current_exe_has_stable_team_identity() {
                let secrets_path = data_dir.join(SECRETS_FILENAME);
                tracing::info!(
                    backend = "file-0600",
                    "using private 0600 plugin credential store for self-signed macOS build"
                );
                return Self::with_backend(Arc::new(FileKeychainBackend::open(
                    secrets_path,
                    Some(Arc::new(OsKeychainBackend)),
                )));
            }
        }

        #[cfg(not(target_os = "macos"))]
        let _ = data_dir;

        Self::new_os()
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
    use tempfile::TempDir;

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

    #[test]
    fn detects_stable_apple_team_identity_from_codesign_output() {
        let apple_signed = "\
Executable=/Applications/LunaMPV.app/Contents/MacOS/lunampv
Identifier=io.nexusyyan.lunampv
Authority=Apple Development: Demo User (ABC1234567)
TeamIdentifier=AB12CD34EF
";
        assert!(parse_codesign_has_stable_team_identity(apple_signed));

        let self_signed = "\
Executable=/Applications/LunaMPV.app/Contents/MacOS/lunampv
Identifier=io.nexusyyan.lunampv
Authority=Nexusyyan Open Source
TeamIdentifier=not set
";
        assert!(!parse_codesign_has_stable_team_identity(self_signed));

        let adhoc = "\
Executable=/Applications/LunaMPV.app/Contents/MacOS/lunampv
Signature=adhoc
TeamIdentifier=not set
";
        assert!(!parse_codesign_has_stable_team_identity(adhoc));
        assert!(!parse_codesign_has_stable_team_identity(""));
    }

    #[test]
    fn file_keychain_persists_with_0600_and_redacts_debug() {
        let tmp = TempDir::new().expect("tempdir");
        let path = tmp.path().join(SECRETS_FILENAME);
        let backend = Arc::new(FileKeychainBackend::open(&path, None));
        let kc = PluginKeychain::with_backend(backend.clone());

        assert!(!path.exists());
        kc.set("online-danmaku", "bilibili_cookies", "SESSDATA=secret123")
            .expect("set");
        assert!(path.exists());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).expect("meta").permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let dbg = format!("{backend:?}");
        assert!(dbg.contains("[REDACTED]"));
        assert!(!dbg.contains("secret123"));

        // Reload in a fresh backend instance.
        let reloaded = PluginKeychain::with_backend(Arc::new(FileKeychainBackend::open(&path, None)));
        assert_eq!(
            reloaded
                .get("online-danmaku", "bilibili_cookies")
                .expect("reloaded get"),
            Some("SESSDATA=secret123".into())
        );

        reloaded
            .delete("online-danmaku", "bilibili_cookies")
            .expect("delete");
        assert_eq!(
            reloaded
                .get("online-danmaku", "bilibili_cookies")
                .expect("after delete"),
            None
        );
    }

    #[test]
    fn file_keychain_migrates_once_from_legacy_backend_and_never_reprompts() {
        let tmp = TempDir::new().expect("tempdir");
        let path = tmp.path().join(SECRETS_FILENAME);
        let legacy = Arc::new(MemoryKeychainBackend::default());
        legacy
            .set(
                "io.nexusyyan.lunampv.plugin.online-danmaku",
                "bilibili_cookies",
                "SESSDATA=migrated",
            )
            .expect("seed legacy");

        let backend = Arc::new(FileKeychainBackend::open_with_metadata_probe(
            &path,
            Some(legacy.clone()),
            false,
        ));
        let kc = PluginKeychain::with_backend(backend);

        // First read migrates from legacy and persists secrets.json.
        assert_eq!(
            kc.get("online-danmaku", "bilibili_cookies").expect("get"),
            Some("SESSDATA=migrated".into())
        );
        assert!(path.exists());

        // Delete from file store and ensure subsequent reads do NOT pull from legacy again.
        kc.delete("online-danmaku", "bilibili_cookies")
            .expect("delete");
        let reloaded = PluginKeychain::with_backend(Arc::new(
            FileKeychainBackend::open_with_metadata_probe(&path, Some(legacy), false),
        ));
        assert_eq!(
            reloaded
                .get("online-danmaku", "bilibili_cookies")
                .expect("after delete"),
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn file_keychain_refuses_symlink_target() {
        let tmp = TempDir::new().expect("tempdir");
        let target = tmp.path().join("real.txt");
        fs::write(&target, "untouched").expect("write target");
        let link = tmp.path().join(SECRETS_FILENAME);
        std::os::unix::fs::symlink(&target, &link).expect("symlink");

        let kc = PluginKeychain::with_backend(Arc::new(FileKeychainBackend::open(&link, None)));
        assert!(kc.set("online-danmaku", "bilibili_cookies", "val").is_err());
        assert_eq!(fs::read_to_string(&target).expect("read"), "untouched");
    }
}
