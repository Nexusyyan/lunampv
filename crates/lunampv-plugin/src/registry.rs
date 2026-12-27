use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, RwLock};

use serde::{Deserialize, Serialize};
use uuid::Uuid;
use zip::ZipArchive;

use crate::error::{PluginError, PluginResult};
use crate::manifest::{
    PluginCapability, PluginManifest, PluginSlot, resolve_contained_path, validate_plugin_id,
    validate_relative_path,
};

const MAX_PLUGIN_ARCHIVE_ENTRIES: usize = 512;
const MAX_PLUGIN_ARCHIVE_BYTES: u64 = 32 * 1024 * 1024;
const STATE_FILE_NAME: &str = "plugins-state.json";

/// Where a discovered plugin originates from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PluginOrigin {
    Builtin,
    User,
}

/// Persisted enablement and granted capabilities for one plugin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginPersistedState {
    pub enabled: bool,
    #[serde(default)]
    pub granted_capabilities: Vec<PluginCapability>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub revoked_capabilities: Vec<PluginCapability>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct PluginsStateFile {
    #[serde(default = "default_state_version")]
    version: u32,
    #[serde(default)]
    plugins: BTreeMap<String, PluginPersistedState>,
}

fn default_state_version() -> u32 {
    1
}

/// Summary metadata for a discovered plugin.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginInfo {
    pub manifest: PluginManifest,
    pub origin: PluginOrigin,
    pub enabled: bool,
    pub granted_capabilities: Vec<PluginCapability>,
    pub root_dir: String,
    pub bundled_files: Vec<String>,
}

/// Flattened frontend-ready record matching the SDK v1 IPC contract.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginRecord {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub author: String,
    #[serde(rename = "api_version", alias = "apiVersion")]
    pub api_version: String,
    pub entry: String,
    pub slots: Vec<PluginSlot>,
    pub capabilities: Vec<PluginCapability>,
    pub granted_capabilities: Vec<PluginCapability>,
    pub enabled: bool,
    pub builtin: bool,
    pub root_dir: String,
    pub module_sources: HashMap<String, String>,
    pub locales: HashMap<String, serde_json::Value>,
}

#[derive(Debug, Clone)]
struct LoadedPlugin {
    manifest: PluginManifest,
    origin: PluginOrigin,
    root_dir: PathBuf,
    bundled_files: Vec<String>,
}

#[derive(Debug, Default)]
struct RegistryInner {
    plugins: BTreeMap<String, LoadedPlugin>,
    state: PluginsStateFile,
}

/// Thread-safe capability enforcement handle shared across all capability bridges.
#[derive(Debug, Clone)]
pub struct PermissionBroker {
    inner: Arc<RwLock<RegistryInner>>,
}

impl PermissionBroker {
    /// Checks that `plugin_id` exists, is enabled, declares `capability`, and has been granted it.
    pub fn require_capability(
        &self,
        plugin_id: &str,
        capability: PluginCapability,
    ) -> PluginResult<()> {
        let guard = self.inner.read().map_err(|_| {
            PluginError::PermissionDenied {
                plugin_id: plugin_id.to_string(),
                capability: capability.to_string(),
                reason: "permission state lock poisoned".into(),
            }
        })?;

        let plugin = guard.plugins.get(plugin_id).ok_or_else(|| {
            PluginError::PermissionDenied {
                plugin_id: plugin_id.to_string(),
                capability: capability.to_string(),
                reason: "plugin is not registered".into(),
            }
        })?;

        let state = guard.state.plugins.get(plugin_id).ok_or_else(|| {
            PluginError::PermissionDenied {
                plugin_id: plugin_id.to_string(),
                capability: capability.to_string(),
                reason: "plugin has no persisted permission state".into(),
            }
        })?;

        if !state.enabled {
            return Err(PluginError::PermissionDenied {
                plugin_id: plugin_id.to_string(),
                capability: capability.to_string(),
                reason: "plugin is disabled".into(),
            });
        }

        if !plugin.manifest.capabilities.contains(&capability) {
            return Err(PluginError::PermissionDenied {
                plugin_id: plugin_id.to_string(),
                capability: capability.to_string(),
                reason: "capability not declared in plugin manifest".into(),
            });
        }

        if !state.granted_capabilities.contains(&capability) {
            return Err(PluginError::PermissionDenied {
                plugin_id: plugin_id.to_string(),
                capability: capability.to_string(),
                reason: "capability not granted by user".into(),
            });
        }

        Ok(())
    }

    /// Returns whether a plugin is currently enabled.
    pub fn is_enabled(&self, plugin_id: &str) -> bool {
        self.inner
            .read()
            .ok()
            .and_then(|g| g.state.plugins.get(plugin_id).map(|s| s.enabled))
            .unwrap_or(false)
    }
}

/// Discovers, validates, installs, and manages LunaMPV declarative plugins.
pub struct PluginManager {
    bundled_dirs: Vec<PathBuf>,
    data_dir: PathBuf,
    inner: Arc<RwLock<RegistryInner>>,
}

impl PluginManager {
    /// Creates a new `PluginManager`, scanning `bundled_dirs` and `<data_dir>/plugins/`.
    pub fn new(bundled_dirs: Vec<PathBuf>, data_dir: PathBuf) -> PluginResult<Self> {
        std::fs::create_dir_all(data_dir.join("plugins"))?;
        let manager = Self {
            bundled_dirs,
            data_dir,
            inner: Arc::new(RwLock::new(RegistryInner::default())),
        };
        manager.refresh()?;
        Ok(manager)
    }

    /// Returns a shareable `PermissionBroker` backed by this manager's live state.
    pub fn permission_broker(&self) -> PermissionBroker {
        PermissionBroker {
            inner: Arc::clone(&self.inner),
        }
    }

    /// Convenience wrapper enforcing capability permissions directly on the manager.
    pub fn require_capability(
        &self,
        plugin_id: &str,
        capability: PluginCapability,
    ) -> PluginResult<()> {
        self.permission_broker()
            .require_capability(plugin_id, capability)
    }

    /// Path to user-installed plugins directory (`<data_dir>/plugins`).
    pub fn user_plugins_dir(&self) -> PathBuf {
        self.data_dir.join("plugins")
    }

    /// Path to persisted state file (`<data_dir>/plugins-state.json`).
    pub fn state_file_path(&self) -> PathBuf {
        self.data_dir.join(STATE_FILE_NAME)
    }

    /// Rescans bundled and user-installed plugins and reconciles `plugins-state.json`.
    pub fn refresh(&self) -> PluginResult<()> {
        let mut state = self.load_state_file()?;
        let mut discovered: BTreeMap<String, LoadedPlugin> = BTreeMap::new();

        // 1. Discover bundled first-party plugins in priority order.
        for dir in &self.bundled_dirs {
            if !dir.is_dir() {
                continue;
            }
            for loaded in scan_plugin_directory(dir, PluginOrigin::Builtin)? {
                discovered.entry(loaded.manifest.id.clone()).or_insert(loaded);
            }
        }

        // 2. Discover user-installed plugins (cannot shadow built-in plugin IDs).
        let user_dir = self.user_plugins_dir();
        if user_dir.is_dir() {
            for loaded in scan_plugin_directory(&user_dir, PluginOrigin::User)? {
                if !discovered.contains_key(&loaded.manifest.id) {
                    discovered.insert(loaded.manifest.id.clone(), loaded);
                }
            }
        }

        // 3. Reconcile state: first-party bundled plugins auto-grant declared capabilities
        //    on first discovery; third-party user plugins start with zero granted capabilities.
        let mut state_dirty = false;
        for (id, plugin) in &discovered {
            match state.plugins.get_mut(id) {
                Some(entry) => {
                    // Drop any granted/revoked capability no longer declared in the manifest.
                    let before_granted = entry.granted_capabilities.len();
                    let before_revoked = entry.revoked_capabilities.len();
                    entry
                        .granted_capabilities
                        .retain(|c| plugin.manifest.capabilities.contains(c));
                    entry
                        .revoked_capabilities
                        .retain(|c| plugin.manifest.capabilities.contains(c));
                    if entry.granted_capabilities.len() != before_granted
                        || entry.revoked_capabilities.len() != before_revoked
                    {
                        state_dirty = true;
                    }
                    // Auto-grant newly introduced first-party built-in capabilities on upgrade,
                    // while strictly honoring any capability the user explicitly revoked.
                    if plugin.origin == PluginOrigin::Builtin {
                        for cap in &plugin.manifest.capabilities {
                            if !entry.granted_capabilities.contains(cap)
                                && !entry.revoked_capabilities.contains(cap)
                            {
                                entry.granted_capabilities.push(*cap);
                                state_dirty = true;
                            }
                        }
                    }
                }
                None => {
                    let granted = match plugin.origin {
                        PluginOrigin::Builtin => plugin.manifest.capabilities.clone(),
                        PluginOrigin::User => Vec::new(),
                    };
                    state.plugins.insert(
                        id.clone(),
                        PluginPersistedState {
                            enabled: true,
                            granted_capabilities: granted,
                            revoked_capabilities: Vec::new(),
                        },
                    );
                    state_dirty = true;
                }
            }
        }

        if state_dirty || !self.state_file_path().exists() {
            self.save_state_file(&state)?;
        }

        let mut guard = self.inner.write().map_err(|_| {
            PluginError::Io(std::io::Error::other("registry write lock poisoned"))
        })?;
        guard.plugins = discovered;
        guard.state = state;
        Ok(())
    }

    /// Lists all discovered plugins with their enabled and granted capability state.
    pub fn list(&self) -> Vec<PluginInfo> {
        let Ok(guard) = self.inner.read() else {
            return Vec::new();
        };
        guard
            .plugins
            .values()
            .map(|p| build_plugin_info(p, guard.state.plugins.get(&p.manifest.id)))
            .collect()
    }

    /// Lists all discovered plugins as flattened frontend-ready `PluginRecord`s, including
    /// inlined JS/MJS module sources and parsed locale maps.
    pub fn list_records(&self) -> PluginResult<Vec<PluginRecord>> {
        let infos = self.list();
        let mut records = Vec::with_capacity(infos.len());
        for info in infos {
            let record = self.build_record_from_info(&info)?;
            records.push(record);
        }
        Ok(records)
    }

    /// Gets metadata for a single plugin by ID.
    pub fn get(&self, plugin_id: &str) -> PluginResult<PluginInfo> {
        let guard = self.inner.read().map_err(|_| {
            PluginError::Io(std::io::Error::other("registry read lock poisoned"))
        })?;
        let plugin = guard
            .plugins
            .get(plugin_id)
            .ok_or_else(|| PluginError::NotFound(plugin_id.to_string()))?;
        Ok(build_plugin_info(
            plugin,
            guard.state.plugins.get(plugin_id),
        ))
    }

    /// Enables or disables a plugin and persists `plugins-state.json`.
    pub fn set_enabled(&self, plugin_id: &str, enabled: bool) -> PluginResult<PluginInfo> {
        let mut guard = self.inner.write().map_err(|_| {
            PluginError::Io(std::io::Error::other("registry write lock poisoned"))
        })?;
        let plugin = guard
            .plugins
            .get(plugin_id)
            .ok_or_else(|| PluginError::NotFound(plugin_id.to_string()))?
            .clone();

        let entry = guard
            .state
            .plugins
            .entry(plugin_id.to_string())
            .or_insert_with(|| PluginPersistedState {
                enabled,
                granted_capabilities: Vec::new(),
                revoked_capabilities: Vec::new(),
            });
        entry.enabled = enabled;
        self.save_state_file(&guard.state)?;

        Ok(build_plugin_info(
            &plugin,
            guard.state.plugins.get(plugin_id),
        ))
    }

    /// Updates user-granted capabilities for a plugin (must be a subset of manifest declarations).
    pub fn set_capabilities(
        &self,
        plugin_id: &str,
        capabilities: Vec<PluginCapability>,
    ) -> PluginResult<PluginInfo> {
        let mut guard = self.inner.write().map_err(|_| {
            PluginError::Io(std::io::Error::other("registry write lock poisoned"))
        })?;
        let plugin = guard
            .plugins
            .get(plugin_id)
            .ok_or_else(|| PluginError::NotFound(plugin_id.to_string()))?
            .clone();

        let mut deduped = Vec::new();
        let mut seen = HashSet::new();
        for cap in capabilities {
            if !plugin.manifest.capabilities.contains(&cap) {
                return Err(PluginError::PermissionDenied {
                    plugin_id: plugin_id.to_string(),
                    capability: cap.to_string(),
                    reason: "cannot grant capability not declared in plugin manifest".into(),
                });
            }
            if seen.insert(cap) {
                deduped.push(cap);
            }
        }

        let revoked: Vec<PluginCapability> = plugin
            .manifest
            .capabilities
            .iter()
            .copied()
            .filter(|c| !deduped.contains(c))
            .collect();

        let entry = guard
            .state
            .plugins
            .entry(plugin_id.to_string())
            .or_insert_with(|| PluginPersistedState {
                enabled: true,
                granted_capabilities: Vec::new(),
                revoked_capabilities: Vec::new(),
            });
        entry.granted_capabilities = deduped;
        entry.revoked_capabilities = revoked;
        self.save_state_file(&guard.state)?;

        Ok(build_plugin_info(
            &plugin,
            guard.state.plugins.get(plugin_id),
        ))
    }

    /// Installs a user plugin from either a directory or a `.zip` archive with strict zip-slip
    /// protection and manifest validation. Third-party installs start with NO granted capabilities.
    pub fn install_from_path(&self, source_path: &Path) -> PluginResult<PluginInfo> {
        if !source_path.exists() {
            return Err(PluginError::Archive(format!(
                "source path does not exist: {}",
                source_path.display()
            )));
        }

        let staging_parent = self.data_dir.join(".plugin-staging");
        std::fs::create_dir_all(&staging_parent)?;
        let staging_dir = staging_parent.join(format!("install-{}", Uuid::new_v4().simple()));
        std::fs::create_dir_all(&staging_dir)?;

        let install_res = (|| -> PluginResult<PluginInfo> {
            let candidate_root = if source_path.is_dir() {
                copy_dir_safe(source_path, &staging_dir)?;
                staging_dir.clone()
            } else if source_path.is_file() {
                extract_plugin_zip_safe(source_path, &staging_dir)?;
                locate_staged_plugin_root(&staging_dir)?
            } else {
                return Err(PluginError::Archive(
                    "source path must be a directory or .zip file".into(),
                ));
            };

            let manifest_path = candidate_root.join("plugin.json");
            if !manifest_path.is_file() {
                return Err(PluginError::InvalidManifest(
                    "missing plugin.json in plugin package".into(),
                ));
            }
            let manifest = PluginManifest::from_file(&manifest_path)?;

            // Verify entry file exists and stays within the staged plugin root.
            let entry_resolved = resolve_contained_path(&candidate_root, &manifest.entry)?;
            if !entry_resolved.is_file() {
                return Err(PluginError::InvalidManifest(format!(
                    "plugin entry file '{}' does not exist",
                    manifest.entry
                )));
            }

            // Verify every declared locale file exists and stays contained.
            for rel_locale in manifest.locales.values() {
                let locale_resolved = resolve_contained_path(&candidate_root, rel_locale)?;
                if !locale_resolved.is_file() {
                    return Err(PluginError::InvalidManifest(format!(
                        "plugin locale file '{}' does not exist",
                        rel_locale
                    )));
                }
            }

            // Refuse shadowing a built-in plugin ID.
            {
                let guard = self.inner.read().map_err(|_| {
                    PluginError::Io(std::io::Error::other("registry read lock poisoned"))
                })?;
                if let Some(existing) = guard.plugins.get(&manifest.id)
                    && existing.origin == PluginOrigin::Builtin
                {
                    return Err(PluginError::InvalidManifest(format!(
                        "cannot overwrite built-in plugin '{}'",
                        manifest.id
                    )));
                }
            }

            let target_dir = self.user_plugins_dir().join(&manifest.id);
            if target_dir.exists() {
                std::fs::remove_dir_all(&target_dir)?;
            }
            std::fs::create_dir_all(self.user_plugins_dir())?;
            move_dir_with_fallback(&candidate_root, &target_dir)?;

            // Reset granted capabilities on fresh install/reinstall so third-party permissions
            // require explicit user grant.
            {
                let mut guard = self.inner.write().map_err(|_| {
                    PluginError::Io(std::io::Error::other("registry write lock poisoned"))
                })?;
                guard.state.plugins.insert(
                    manifest.id.clone(),
                    PluginPersistedState {
                        enabled: true,
                        granted_capabilities: Vec::new(),
                        revoked_capabilities: Vec::new(),
                    },
                );
                self.save_state_file(&guard.state)?;
            }

            self.refresh()?;
            self.get(&manifest.id)
        })();

        let _ = std::fs::remove_dir_all(&staging_dir);
        install_res
    }

    /// Removes a user-installed plugin. Refuses deleting built-in plugins.
    pub fn uninstall(&self, plugin_id: &str) -> PluginResult<()> {
        validate_plugin_id(plugin_id)?;

        let (origin, root_dir) = {
            let guard = self.inner.read().map_err(|_| {
                PluginError::Io(std::io::Error::other("registry read lock poisoned"))
            })?;
            let plugin = guard
                .plugins
                .get(plugin_id)
                .ok_or_else(|| PluginError::NotFound(plugin_id.to_string()))?;
            (plugin.origin, plugin.root_dir.clone())
        };

        if origin == PluginOrigin::Builtin {
            return Err(PluginError::CannotUninstallBuiltin(plugin_id.to_string()));
        }

        // Verify target directory is strictly inside `<data_dir>/plugins/`.
        let canonical_user_dir = std::fs::canonicalize(self.user_plugins_dir())?;
        let canonical_target = std::fs::canonicalize(&root_dir)?;
        if !canonical_target.starts_with(&canonical_user_dir) || canonical_target == canonical_user_dir
        {
            return Err(PluginError::PathViolation(format!(
                "refusing to remove directory outside user plugins dir: {}",
                root_dir.display()
            )));
        }

        std::fs::remove_dir_all(&canonical_target)?;

        {
            let mut guard = self.inner.write().map_err(|_| {
                PluginError::Io(std::io::Error::other("registry write lock poisoned"))
            })?;
            guard.plugins.remove(plugin_id);
            guard.state.plugins.remove(plugin_id);
            self.save_state_file(&guard.state)?;
        }

        Ok(())
    }

    /// Reads the plugin's declared JS/MJS entrypoint source with strict root containment.
    pub fn load_entry_source(&self, plugin_id: &str) -> PluginResult<String> {
        let (root_dir, entry) = self.plugin_root_and_entry(plugin_id)?;
        let resolved = resolve_contained_path(&root_dir, &entry)?;
        Ok(std::fs::read_to_string(resolved)?)
    }

    /// Reads any relative text file inside a plugin directory (for multi-file ESM modules or templates)
    /// with strict canonical path containment.
    pub fn load_plugin_file(&self, plugin_id: &str, relative_path: &str) -> PluginResult<String> {
        let root_dir = self.plugin_root(plugin_id)?;
        let resolved = resolve_contained_path(&root_dir, relative_path)?;
        if !resolved.is_file() {
            return Err(PluginError::PathViolation(format!(
                "plugin file '{}' is not a regular file",
                relative_path
            )));
        }
        Ok(std::fs::read_to_string(resolved)?)
    }

    /// Loads all `.js` and `.mjs` files inside a plugin directory as a `relative_path -> source` map
    /// so the WebView plugin runtime can link sibling ES modules via Blob URLs.
    pub fn load_module_sources(&self, plugin_id: &str) -> PluginResult<HashMap<String, String>> {
        let (root_dir, files) = {
            let guard = self.inner.read().map_err(|_| {
                PluginError::Io(std::io::Error::other("registry read lock poisoned"))
            })?;
            let plugin = guard
                .plugins
                .get(plugin_id)
                .ok_or_else(|| PluginError::NotFound(plugin_id.to_string()))?;
            (plugin.root_dir.clone(), plugin.bundled_files.clone())
        };

        let mut sources = HashMap::new();
        for rel in files {
            let lower = rel.to_ascii_lowercase();
            if lower.ends_with(".js") || lower.ends_with(".mjs") {
                if lower.ends_with(".test.mjs") || lower.ends_with(".test.js") {
                    continue;
                }
                let resolved = resolve_contained_path(&root_dir, &rel)?;
                if resolved.is_file() {
                    sources.insert(rel, std::fs::read_to_string(resolved)?);
                }
            }
        }
        Ok(sources)
    }

    /// Loads a plugin's locale JSON for `lang`, falling back to `"en"` when unavailable.
    pub fn load_locale(&self, plugin_id: &str, lang: &str) -> PluginResult<serde_json::Value> {
        let (root_dir, locales) = {
            let guard = self.inner.read().map_err(|_| {
                PluginError::Io(std::io::Error::other("registry read lock poisoned"))
            })?;
            let plugin = guard
                .plugins
                .get(plugin_id)
                .ok_or_else(|| PluginError::NotFound(plugin_id.to_string()))?;
            (plugin.root_dir.clone(), plugin.manifest.locales.clone())
        };

        let rel_opt = locales.get(lang).or_else(|| locales.get("en"));
        let Some(rel_path) = rel_opt else {
            return Ok(serde_json::json!({}));
        };
        let resolved = resolve_contained_path(&root_dir, rel_path)?;
        let raw = std::fs::read_to_string(resolved)?;
        let parsed: serde_json::Value = serde_json::from_str(&raw)?;
        Ok(parsed)
    }

    /// Loads all declared locale maps for a plugin.
    pub fn load_all_locales(
        &self,
        plugin_id: &str,
    ) -> PluginResult<HashMap<String, serde_json::Value>> {
        let (root_dir, locales) = {
            let guard = self.inner.read().map_err(|_| {
                PluginError::Io(std::io::Error::other("registry read lock poisoned"))
            })?;
            let plugin = guard
                .plugins
                .get(plugin_id)
                .ok_or_else(|| PluginError::NotFound(plugin_id.to_string()))?;
            (plugin.root_dir.clone(), plugin.manifest.locales.clone())
        };

        let mut out = HashMap::new();
        for (lang, rel_path) in locales {
            if let Ok(resolved) = resolve_contained_path(&root_dir, &rel_path)
                && let Ok(raw) = std::fs::read_to_string(resolved)
                && let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw)
            {
                out.insert(lang, parsed);
            }
        }
        Ok(out)
    }

    fn build_record_from_info(&self, info: &PluginInfo) -> PluginResult<PluginRecord> {
        let module_sources = self.load_module_sources(&info.manifest.id)?;
        let locales = self.load_all_locales(&info.manifest.id)?;
        Ok(PluginRecord {
            id: info.manifest.id.clone(),
            name: info.manifest.name.clone(),
            version: info.manifest.version.clone(),
            description: info.manifest.description.clone(),
            author: info.manifest.author.clone(),
            api_version: info.manifest.api_version.clone(),
            entry: info.manifest.entry.clone(),
            slots: info.manifest.slots.clone(),
            capabilities: info.manifest.capabilities.clone(),
            granted_capabilities: info.granted_capabilities.clone(),
            enabled: info.enabled,
            builtin: info.origin == PluginOrigin::Builtin,
            root_dir: info.root_dir.clone(),
            module_sources,
            locales,
        })
    }

    fn plugin_root(&self, plugin_id: &str) -> PluginResult<PathBuf> {
        let guard = self.inner.read().map_err(|_| {
            PluginError::Io(std::io::Error::other("registry read lock poisoned"))
        })?;
        guard
            .plugins
            .get(plugin_id)
            .map(|p| p.root_dir.clone())
            .ok_or_else(|| PluginError::NotFound(plugin_id.to_string()))
    }

    fn plugin_root_and_entry(&self, plugin_id: &str) -> PluginResult<(PathBuf, String)> {
        let guard = self.inner.read().map_err(|_| {
            PluginError::Io(std::io::Error::other("registry read lock poisoned"))
        })?;
        guard
            .plugins
            .get(plugin_id)
            .map(|p| (p.root_dir.clone(), p.manifest.entry.clone()))
            .ok_or_else(|| PluginError::NotFound(plugin_id.to_string()))
    }

    fn load_state_file(&self) -> PluginResult<PluginsStateFile> {
        let path = self.state_file_path();
        if !path.is_file() {
            return Ok(PluginsStateFile::default());
        }
        let raw = std::fs::read_to_string(&path)?;
        match serde_json::from_str(&raw) {
            Ok(parsed) => Ok(parsed),
            Err(err) => {
                tracing::warn!("corrupted plugins-state.json ignored: {err}");
                Ok(PluginsStateFile::default())
            }
        }
    }

    fn save_state_file(&self, state: &PluginsStateFile) -> PluginResult<()> {
        let path = self.state_file_path();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let bytes = serde_json::to_vec_pretty(state)?;
        atomic_write_bytes(&path, &bytes)
    }
}

pub(crate) fn atomic_write_bytes(path: &Path, bytes: &[u8]) -> PluginResult<()> {
    let parent = path
        .parent()
        .ok_or_else(|| PluginError::Io(std::io::Error::other("missing parent directory")))?;
    std::fs::create_dir_all(parent)?;
    let tmp_name = format!(
        ".{}.{}.tmp",
        path.file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("state"),
        Uuid::new_v4().simple()
    );
    let tmp_path = parent.join(tmp_name);
    std::fs::write(&tmp_path, bytes)?;
    if let Err(err) = std::fs::rename(&tmp_path, path) {
        // On Windows rename fails if destination already exists; fall back safely.
        #[cfg(target_os = "windows")]
        {
            if path.exists() {
                let _ = std::fs::remove_file(path);
                if std::fs::rename(&tmp_path, path).is_ok() {
                    return Ok(());
                }
            }
        }
        let _ = std::fs::remove_file(&tmp_path);
        return Err(PluginError::Io(err));
    }
    Ok(())
}

fn build_plugin_info(plugin: &LoadedPlugin, state: Option<&PluginPersistedState>) -> PluginInfo {
    let (enabled, granted_capabilities) = match state {
        Some(s) => (s.enabled, s.granted_capabilities.clone()),
        None => (false, Vec::new()),
    };
    PluginInfo {
        manifest: plugin.manifest.clone(),
        origin: plugin.origin,
        enabled,
        granted_capabilities,
        root_dir: plugin.root_dir.to_string_lossy().into_owned(),
        bundled_files: plugin.bundled_files.clone(),
    }
}

fn scan_plugin_directory(base_dir: &Path, origin: PluginOrigin) -> PluginResult<Vec<LoadedPlugin>> {
    let mut results = Vec::new();
    let entries = std::fs::read_dir(base_dir)?;
    for entry_res in entries {
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => continue,
        };
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let manifest_path = path.join("plugin.json");
        if !manifest_path.is_file() {
            continue;
        }
        match PluginManifest::from_file(&manifest_path) {
            Ok(manifest) => {
                if resolve_contained_path(&path, &manifest.entry).is_err() {
                    tracing::warn!(
                        "skipping plugin '{}' with missing or invalid entry '{}'",
                        manifest.id,
                        manifest.entry
                    );
                    continue;
                }
                let canonical_root = std::fs::canonicalize(&path).unwrap_or(path);
                let bundled_files = collect_relative_files(&canonical_root).unwrap_or_default();
                results.push(LoadedPlugin {
                    manifest,
                    origin,
                    root_dir: canonical_root,
                    bundled_files,
                });
            }
            Err(err) => {
                tracing::warn!(
                    "skipping invalid plugin manifest at '{}': {err}",
                    manifest_path.display()
                );
            }
        }
    }
    Ok(results)
}

fn collect_relative_files(root: &Path) -> PluginResult<Vec<String>> {
    let mut out = Vec::new();
    collect_relative_files_inner(root, root, 0, &mut out)?;
    out.sort();
    Ok(out)
}

fn collect_relative_files_inner(
    root: &Path,
    current: &Path,
    depth: usize,
    out: &mut Vec<String>,
) -> PluginResult<()> {
    if depth > 6 || out.len() >= MAX_PLUGIN_ARCHIVE_ENTRIES {
        return Ok(());
    }
    for entry in std::fs::read_dir(current)? {
        let entry = entry?;
        let meta = std::fs::symlink_metadata(entry.path())?;
        if meta.file_type().is_symlink() {
            continue;
        }
        let path = entry.path();
        if meta.is_dir() {
            collect_relative_files_inner(root, &path, depth + 1, out)?;
        } else if meta.is_file()
            && let Ok(rel) = path.strip_prefix(root)
        {
            let rel_str = rel
                .components()
                .filter_map(|c| match c {
                    Component::Normal(os) => os.to_str(),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("/");
            if !rel_str.is_empty() {
                out.push(rel_str);
            }
        }
    }
    Ok(())
}

fn copy_dir_safe(src: &Path, dst: &Path) -> PluginResult<()> {
    let mut total_bytes: u64 = 0;
    let mut total_entries: usize = 0;
    copy_dir_safe_inner(src, dst, 0, &mut total_entries, &mut total_bytes)
}

fn copy_dir_safe_inner(
    src: &Path,
    dst: &Path,
    depth: usize,
    total_entries: &mut usize,
    total_bytes: &mut u64,
) -> PluginResult<()> {
    if depth > 8 {
        return Err(PluginError::Archive(
            "plugin directory nesting exceeds limit".into(),
        ));
    }
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let path = entry.path();
        let meta = std::fs::symlink_metadata(&path)?;
        if meta.file_type().is_symlink() {
            return Err(PluginError::PathViolation(format!(
                "symlinks are not permitted in plugin packages: {}",
                path.display()
            )));
        }
        *total_entries += 1;
        if *total_entries > MAX_PLUGIN_ARCHIVE_ENTRIES {
            return Err(PluginError::Archive(
                "plugin exceeds maximum file entry limit".into(),
            ));
        }
        let target = dst.join(entry.file_name());
        if meta.is_dir() {
            copy_dir_safe_inner(&path, &target, depth + 1, total_entries, total_bytes)?;
        } else if meta.is_file() {
            *total_bytes = total_bytes.saturating_add(meta.len());
            if *total_bytes > MAX_PLUGIN_ARCHIVE_BYTES {
                return Err(PluginError::Archive(
                    "plugin exceeds maximum unpacked size limit".into(),
                ));
            }
            std::fs::copy(&path, &target)?;
        }
    }
    Ok(())
}

fn extract_plugin_zip_safe(zip_path: &Path, dest_dir: &Path) -> PluginResult<()> {
    let file = File::open(zip_path)?;
    let mut archive = ZipArchive::new(file)
        .map_err(|e| PluginError::Archive(format!("invalid zip archive: {e}")))?;

    if archive.len() > MAX_PLUGIN_ARCHIVE_ENTRIES {
        return Err(PluginError::Archive(format!(
            "zip archive exceeds entry limit of {MAX_PLUGIN_ARCHIVE_ENTRIES}"
        )));
    }

    let mut total_unpacked: u64 = 0;

    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| PluginError::Archive(format!("zip entry error: {e}")))?;
        let raw_name = entry.name().to_string();

        // Ignore macOS Finder metadata folders.
        if raw_name.starts_with("__MACOSX/") || raw_name == "__MACOSX" {
            continue;
        }

        // Reject zip symlinks (Unix mode 0o120000).
        if let Some(mode) = entry.unix_mode()
            && (mode & 0o170000) == 0o120000
        {
            return Err(PluginError::PathViolation(format!(
                "symlink entry rejected in plugin zip: {raw_name}"
            )));
        }

        let trimmed = raw_name.trim_end_matches('/');
        if trimmed.is_empty() {
            continue;
        }
        let clean_rel = validate_relative_path(trimmed)?;
        let out_path = dest_dir.join(&clean_rel);

        if entry.is_dir() || raw_name.ends_with('/') {
            std::fs::create_dir_all(&out_path)?;
            continue;
        }

        if let Some(parent) = out_path.parent() {
            std::fs::create_dir_all(parent)?;
        }

        let mut out_file = File::create(&out_path)?;
        let mut buf = [0u8; 8192];
        loop {
            let n = entry.read(&mut buf)?;
            if n == 0 {
                break;
            }
            total_unpacked = total_unpacked.saturating_add(n as u64);
            if total_unpacked > MAX_PLUGIN_ARCHIVE_BYTES {
                return Err(PluginError::Archive(
                    "zip archive exceeds maximum unpacked size".into(),
                ));
            }
            std::io::Write::write_all(&mut out_file, &buf[..n])?;
        }
    }

    Ok(())
}

fn locate_staged_plugin_root(staging_dir: &Path) -> PluginResult<PathBuf> {
    if staging_dir.join("plugin.json").is_file() {
        return Ok(staging_dir.to_path_buf());
    }
    let mut dirs = Vec::new();
    for entry in std::fs::read_dir(staging_dir)? {
        let entry = entry?;
        let path = entry.path();
        if path.is_dir() {
            dirs.push(path);
        }
    }
    if dirs.len() == 1 && dirs[0].join("plugin.json").is_file() {
        return Ok(dirs.remove(0));
    }
    Err(PluginError::InvalidManifest(
        "plugin.json not found at archive root or single top-level folder".into(),
    ))
}

fn move_dir_with_fallback(src: &Path, dst: &Path) -> PluginResult<()> {
    if std::fs::rename(src, dst).is_ok() {
        return Ok(());
    }
    copy_dir_safe(src, dst)?;
    let _ = std::fs::remove_dir_all(src);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use tempfile::TempDir;
    use zip::write::SimpleFileOptions;

    fn write_sample_plugin(dir: &Path, id: &str, caps: &[&str]) {
        let pdir = dir.join(id);
        std::fs::create_dir_all(pdir.join("locales")).expect("mkdir");
        let manifest = serde_json::json!({
            "id": id,
            "name": format!("Plugin {id}"),
            "version": "1.0.0",
            "description": "Test plugin",
            "author": "Tester",
            "apiVersion": "1.0",
            "entry": "index.js",
            "slots": ["inspector-tab"],
            "capabilities": caps,
            "locales": {
                "en": "locales/en.json"
            }
        });
        std::fs::write(
            pdir.join("plugin.json"),
            serde_json::to_vec_pretty(&manifest).expect("json"),
        )
        .expect("write manifest");
        std::fs::write(pdir.join("index.js"), "export function activate() {}\n")
            .expect("write entry");
        std::fs::write(pdir.join("helper.js"), "export const ok = true;\n")
            .expect("write helper");
        std::fs::write(pdir.join("locales/en.json"), r#"{"title":"Hello"}"#)
            .expect("write locale");
    }

    #[test]
    fn bundled_plugins_auto_grant_and_persist_changes() {
        let tmp = TempDir::new().expect("tempdir");
        let bundled = tmp.path().join("bundled");
        let data = tmp.path().join("data");
        std::fs::create_dir_all(&bundled).expect("mkdir");
        write_sample_plugin(&bundled, "quality-lab", &["mpv", "storage"]);

        let mgr = PluginManager::new(vec![bundled.clone()], data.clone()).expect("init");
        let list = mgr.list();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].origin, PluginOrigin::Builtin);
        assert!(list[0].enabled);
        assert!(mgr.require_capability("quality-lab", PluginCapability::Mpv).is_ok());
        assert!(
            mgr.require_capability("quality-lab", PluginCapability::Subprocess)
                .is_err()
        );

        // Disable persists across reload and denies capability.
        mgr.set_enabled("quality-lab", false).expect("disable");
        assert!(matches!(
            mgr.require_capability("quality-lab", PluginCapability::Mpv),
            Err(PluginError::PermissionDenied { .. })
        ));

        let mgr2 = PluginManager::new(vec![bundled], data).expect("reload");
        assert!(!mgr2.get("quality-lab").expect("get").enabled);
        assert!(matches!(
            mgr2.uninstall("quality-lab"),
            Err(PluginError::CannotUninstallBuiltin(_))
        ));
    }

    #[test]
    fn installs_from_zip_enforces_explicit_grants_and_uninstalls() {
        let tmp = TempDir::new().expect("tempdir");
        let data = tmp.path().join("data");
        let zip_path = tmp.path().join("third-party.zip");

        let file = File::create(&zip_path).expect("create zip");
        let mut zip = zip::ZipWriter::new(file);
        let opts = SimpleFileOptions::default();
        zip.start_file("my-ext/plugin.json", opts).expect("start");
        zip.write_all(
            br#"{
                "id": "my-ext",
                "name": "My Ext",
                "version": "0.2.0",
                "apiVersion": "1.0",
                "entry": "index.js",
                "slots": ["hud-overlay"],
                "capabilities": ["http-fetch", "storage"],
                "locales": {"en": "locales/en.json"}
            }"#,
        )
        .expect("write");
        zip.start_file("my-ext/index.js", opts).expect("start");
        zip.write_all(b"export function activate(ctx) { return () => {}; }")
            .expect("write");
        zip.start_file("my-ext/locales/en.json", opts).expect("start");
        zip.write_all(br#"{"hello":"world"}"#).expect("write");
        zip.finish().expect("finish");

        let mgr = PluginManager::new(vec![], data).expect("init");
        let installed = mgr.install_from_path(&zip_path).expect("install");
        assert_eq!(installed.origin, PluginOrigin::User);
        assert!(installed.granted_capabilities.is_empty());

        // Capability denied until explicitly granted.
        assert!(matches!(
            mgr.require_capability("my-ext", PluginCapability::HttpFetch),
            Err(PluginError::PermissionDenied { .. })
        ));

        mgr.set_capabilities("my-ext", vec![PluginCapability::HttpFetch])
            .expect("grant");
        assert!(
            mgr.require_capability("my-ext", PluginCapability::HttpFetch)
                .is_ok()
        );
        // Rejects granting undeclared capability.
        assert!(
            mgr.set_capabilities("my-ext", vec![PluginCapability::Subprocess])
                .is_err()
        );

        let src = mgr.load_entry_source("my-ext").expect("load entry");
        assert!(src.contains("activate"));
        let loc = mgr.load_locale("my-ext", "zh-CN").expect("fallback to en");
        assert_eq!(loc["hello"], "world");

        // Rejects traversal on load_plugin_file.
        assert!(mgr.load_plugin_file("my-ext", "../plugins-state.json").is_err());

        mgr.uninstall("my-ext").expect("uninstall");
        assert!(mgr.get("my-ext").is_err());
    }

    #[test]
    fn rejects_zip_slip_archive() {
        let tmp = TempDir::new().expect("tempdir");
        let data = tmp.path().join("data");
        let zip_path = tmp.path().join("evil.zip");

        let file = File::create(&zip_path).expect("create zip");
        let mut zip = zip::ZipWriter::new(file);
        let opts = SimpleFileOptions::default();
        zip.start_file("../../escape.txt", opts).expect("start");
        zip.write_all(b"pwned").expect("write");
        zip.finish().expect("finish");

        let mgr = PluginManager::new(vec![], data).expect("init");
        let err = mgr.install_from_path(&zip_path).expect_err("must fail");
        assert!(matches!(err, PluginError::PathViolation(_)));
        assert!(!tmp.path().join("escape.txt").exists());
    }

    #[test]
    fn auto_grants_new_builtin_capability_on_upgrade_and_preserves_revocation() {
        let tmp = TempDir::new().expect("tempdir");
        let bundled = tmp.path().join("bundled");
        let plugin_dir = bundled.join("watch-together");
        let data = tmp.path().join("data");
        std::fs::create_dir_all(&plugin_dir).expect("mkdir plugin");
        std::fs::create_dir_all(&data).expect("mkdir data");
        std::fs::write(plugin_dir.join("index.js"), "export function activate() {}").expect("js");
        std::fs::write(
            plugin_dir.join("plugin.json"),
            r#"{
                "id": "watch-together",
                "name": "Watch Together",
                "version": "0.1.0",
                "apiVersion": "1.0",
                "entry": "index.js",
                "slots": ["inspector-tab"],
                "capabilities": ["mpv", "ws", "http-range-share", "screen-capture", "storage"]
            }"#,
        )
        .expect("manifest");

        // Simulate legacy plugins-state.json written before `screen-capture` existed.
        std::fs::write(
            data.join(STATE_FILE_NAME),
            r#"{
                "version": 1,
                "plugins": {
                    "watch-together": {
                        "enabled": true,
                        "granted_capabilities": ["mpv", "ws", "http-range-share", "storage"]
                    }
                }
            }"#,
        )
        .expect("legacy state");

        let mgr = PluginManager::new(vec![bundled.clone()], data.clone()).expect("init");
        assert!(
            mgr.require_capability("watch-together", PluginCapability::ScreenCapture)
                .is_ok(),
            "upgraded built-in plugin must auto-grant newly declared capability"
        );

        // Explicit user revocation must persist across refresh/restart.
        mgr.set_capabilities(
            "watch-together",
            vec![
                PluginCapability::Mpv,
                PluginCapability::Ws,
                PluginCapability::HttpRangeShare,
                PluginCapability::Storage,
            ],
        )
        .expect("revoke screen-capture");
        mgr.refresh().expect("refresh after revoke");
        assert!(
            mgr.require_capability("watch-together", PluginCapability::ScreenCapture)
                .is_err(),
            "explicitly revoked built-in capability must remain revoked after refresh"
        );
    }
}
