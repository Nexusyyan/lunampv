use std::collections::{HashMap, HashSet};
use std::fmt;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{PluginError, PluginResult};

pub const SUPPORTED_API_VERSION: &str = "1.0";
const MAX_PLUGIN_ID_LEN: usize = 64;

/// UI slots a declarative plugin can register into.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PluginSlot {
    HudOverlay,
    InspectorTab,
    EmptyStateAction,
    ToolbarAction,
    SettingsTab,
}

impl PluginSlot {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::HudOverlay => "hud-overlay",
            Self::InspectorTab => "inspector-tab",
            Self::EmptyStateAction => "empty-state-action",
            Self::ToolbarAction => "toolbar-action",
            Self::SettingsTab => "settings-tab",
        }
    }
}

impl fmt::Display for PluginSlot {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Privileged host capabilities gated by the PermissionBroker.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PluginCapability {
    Mpv,
    Ws,
    HttpRangeShare,
    ScreenCapture,
    Keychain,
    Subprocess,
    Storage,
    HttpFetch,
    FsReadShaders,
}

impl PluginCapability {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Mpv => "mpv",
            Self::Ws => "ws",
            Self::HttpRangeShare => "http-range-share",
            Self::ScreenCapture => "screen-capture",
            Self::Keychain => "keychain",
            Self::Subprocess => "subprocess",
            Self::Storage => "storage",
            Self::HttpFetch => "http-fetch",
            Self::FsReadShaders => "fs-read-shaders",
        }
    }
}

impl fmt::Display for PluginCapability {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Declarative `plugin.json` manifest specification.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginManifest {
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub author: String,
    #[serde(rename = "apiVersion", alias = "api_version")]
    pub api_version: String,
    pub entry: String,
    #[serde(default)]
    pub slots: Vec<PluginSlot>,
    #[serde(default)]
    pub capabilities: Vec<PluginCapability>,
    #[serde(default)]
    pub locales: HashMap<String, String>,
}

/// Validates a strict plugin identifier slug matching `[a-z0-9-]+`.
pub fn validate_plugin_id(id: &str) -> PluginResult<()> {
    if id.is_empty() || id.len() > MAX_PLUGIN_ID_LEN {
        return Err(PluginError::InvalidId(format!(
            "plugin id length must be 1..={MAX_PLUGIN_ID_LEN}, got {}",
            id.len()
        )));
    }
    if id.starts_with('-') || id.ends_with('-') {
        return Err(PluginError::InvalidId(format!(
            "plugin id '{id}' cannot start or end with '-'"
        )));
    }
    if !id
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err(PluginError::InvalidId(format!(
            "plugin id '{id}' must match [a-z0-9-]+"
        )));
    }
    Ok(())
}

/// Validates that `relative` is a safe, relative path with zero traversal or drive prefixes.
pub fn validate_relative_path(relative: &str) -> PluginResult<PathBuf> {
    if relative.is_empty() {
        return Err(PluginError::PathViolation("empty relative path".into()));
    }
    if relative.contains('\0') {
        return Err(PluginError::PathViolation(
            "path contains NUL byte".into(),
        ));
    }
    if relative.starts_with('/') || relative.starts_with('\\') {
        return Err(PluginError::PathViolation(format!(
            "absolute path not allowed: {relative}"
        )));
    }
    // Reject Windows drive prefix like "C:" on all platforms.
    let bytes = relative.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(PluginError::PathViolation(format!(
            "drive prefix not allowed: {relative}"
        )));
    }
    if relative.contains('\\') {
        return Err(PluginError::PathViolation(format!(
            "backslash separator not allowed in plugin path: {relative}"
        )));
    }

    let mut clean = PathBuf::new();
    for segment in relative.split('/') {
        if segment.is_empty() || segment == "." {
            return Err(PluginError::PathViolation(format!(
                "non-normalized segment in path: {relative}"
            )));
        }
        if segment == ".." {
            return Err(PluginError::PathViolation(format!(
                "parent traversal not allowed: {relative}"
            )));
        }
        clean.push(segment);
    }

    for comp in clean.components() {
        match comp {
            Component::Normal(_) => {}
            _ => {
                return Err(PluginError::PathViolation(format!(
                    "disallowed path component in: {relative}"
                )));
            }
        }
    }

    if clean.as_os_str().is_empty() {
        return Err(PluginError::PathViolation("empty normalized path".into()));
    }

    Ok(clean)
}

/// Resolves a relative path inside `plugin_root` and enforces strict canonical containment.
pub fn resolve_contained_path(plugin_root: &Path, relative: &str) -> PluginResult<PathBuf> {
    let rel_clean = validate_relative_path(relative)?;
    let canonical_root = std::fs::canonicalize(plugin_root).map_err(|e| {
        PluginError::PathViolation(format!(
            "failed to canonicalize plugin root '{}': {e}",
            plugin_root.display()
        ))
    })?;
    let joined = canonical_root.join(&rel_clean);
    let canonical_target = std::fs::canonicalize(&joined).map_err(|e| {
        PluginError::PathViolation(format!(
            "plugin file '{}' not accessible: {e}",
            relative
        ))
    })?;
    if !canonical_target.starts_with(&canonical_root) {
        return Err(PluginError::PathViolation(format!(
            "path '{}' escapes plugin root",
            relative
        )));
    }
    Ok(canonical_target)
}

impl PluginManifest {
    /// Parses and validates a `plugin.json` file from disk.
    pub fn from_file(path: &Path) -> PluginResult<Self> {
        let raw = std::fs::read_to_string(path)?;
        let manifest: Self = serde_json::from_str(&raw).map_err(|e| {
            PluginError::InvalidManifest(format!("failed to parse '{}': {e}", path.display()))
        })?;
        manifest.validate()?;
        Ok(manifest)
    }

    /// Validates all manifest fields, API version, entry path, and locale paths.
    pub fn validate(&self) -> PluginResult<()> {
        validate_plugin_id(&self.id)?;

        if self.name.trim().is_empty() {
            return Err(PluginError::InvalidManifest(
                "manifest 'name' cannot be empty".into(),
            ));
        }
        if self.version.trim().is_empty() {
            return Err(PluginError::InvalidManifest(
                "manifest 'version' cannot be empty".into(),
            ));
        }
        if self.api_version != SUPPORTED_API_VERSION {
            return Err(PluginError::InvalidManifest(format!(
                "unsupported apiVersion '{}', expected '{}'",
                self.api_version, SUPPORTED_API_VERSION
            )));
        }

        let entry_path = validate_relative_path(&self.entry)?;
        let entry_ext = entry_path
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        if entry_ext != "js" && entry_ext != "mjs" {
            return Err(PluginError::InvalidManifest(format!(
                "entry '{}' must be a .js or .mjs file",
                self.entry
            )));
        }

        let mut seen_slots = HashSet::new();
        for slot in &self.slots {
            if !seen_slots.insert(*slot) {
                return Err(PluginError::InvalidManifest(format!(
                    "duplicate slot '{}'",
                    slot
                )));
            }
        }

        let mut seen_caps = HashSet::new();
        for cap in &self.capabilities {
            if !seen_caps.insert(*cap) {
                return Err(PluginError::InvalidManifest(format!(
                    "duplicate capability '{}'",
                    cap
                )));
            }
        }

        for (lang, rel_path) in &self.locales {
            if lang.trim().is_empty()
                || !lang
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            {
                return Err(PluginError::InvalidManifest(format!(
                    "invalid locale key '{lang}'"
                )));
            }
            let locale_clean = validate_relative_path(rel_path)?;
            let ext = locale_clean
                .extension()
                .and_then(|s| s.to_str())
                .map(|s| s.to_ascii_lowercase())
                .unwrap_or_default();
            if ext != "json" {
                return Err(PluginError::InvalidManifest(format!(
                    "locale file '{rel_path}' must have .json extension"
                )));
            }
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_plugin_id_rules() {
        assert!(validate_plugin_id("quality-lab").is_ok());
        assert!(validate_plugin_id("watch-together-2").is_ok());
        assert!(validate_plugin_id("a").is_ok());

        assert!(validate_plugin_id("").is_err());
        assert!(validate_plugin_id("-leading").is_err());
        assert!(validate_plugin_id("trailing-").is_err());
        assert!(validate_plugin_id("UpperCase").is_err());
        assert!(validate_plugin_id("under_score").is_err());
        assert!(validate_plugin_id("../escape").is_err());
        assert!(validate_plugin_id(&"a".repeat(65)).is_err());
    }

    #[test]
    fn rejects_path_traversal_and_absolute_paths() {
        assert!(validate_relative_path("index.js").is_ok());
        assert!(validate_relative_path("lib/helper.mjs").is_ok());
        assert!(validate_relative_path("locales/zh-CN.json").is_ok());

        assert!(validate_relative_path("../index.js").is_err());
        assert!(validate_relative_path("a/../../b.js").is_err());
        assert!(validate_relative_path("/etc/passwd").is_err());
        assert!(validate_relative_path("C:/Windows/win.ini").is_err());
        assert!(validate_relative_path("lib\\helper.js").is_err());
        assert!(validate_relative_path("./index.js").is_err());
        assert!(validate_relative_path("").is_err());
    }

    #[test]
    fn parses_manifest_both_api_version_casings() {
        let camel = r#"{
            "id": "quality-lab",
            "name": "Quality Lab",
            "version": "0.1.0",
            "description": "Shaders and telemetry",
            "author": "LunaMPV",
            "apiVersion": "1.0",
            "entry": "index.js",
            "slots": ["inspector-tab", "toolbar-action"],
            "capabilities": ["mpv", "storage", "fs-read-shaders"],
            "locales": { "en": "locales/en.json", "zh-CN": "locales/zh-CN.json" }
        }"#;
        let m1: PluginManifest = serde_json::from_str(camel).expect("parse camelCase");
        assert!(m1.validate().is_ok());
        assert_eq!(m1.api_version, "1.0");

        let snake = camel.replace("\"apiVersion\"", "\"api_version\"");
        let m2: PluginManifest = serde_json::from_str(&snake).expect("parse snake_case");
        assert_eq!(m1, m2);
    }

    #[test]
    fn rejects_bad_api_version_and_entry_traversal() {
        let bad = PluginManifest {
            id: "test-plugin".into(),
            name: "Test".into(),
            version: "0.1.0".into(),
            description: String::new(),
            author: String::new(),
            api_version: "2.0".into(),
            entry: "index.js".into(),
            slots: vec![],
            capabilities: vec![],
            locales: HashMap::new(),
        };
        assert!(bad.validate().is_err());

        let mut traversal = bad;
        traversal.api_version = "1.0".into();
        traversal.entry = "../evil.js".into();
        assert!(traversal.validate().is_err());
    }

    #[cfg(unix)]
    #[test]
    fn resolve_contained_path_blocks_symlink_escape() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::TempDir::new().expect("tempdir");
        let root = tmp.path().join("plugin");
        std::fs::create_dir_all(&root).expect("mkdir");
        let outside = tmp.path().join("secret.txt");
        std::fs::write(&outside, "top-secret").expect("write");
        let link = root.join("leak.js");
        symlink(&outside, &link).expect("symlink");

        assert!(resolve_contained_path(&root, "leak.js").is_err());
    }
}
