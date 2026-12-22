use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use url::Url;
use uuid::Uuid;

use crate::version::normalize_version;

pub const REPO_OWNER: &str = "Nexusyyan";
pub const REPO_NAME: &str = "lunampv";
pub const GITHUB_API_LATEST_URL: &str =
    "https://api.github.com/repos/Nexusyyan/lunampv/releases/latest";
pub const GITHUB_REPO_WEB_PREFIX: &str = "https://github.com/Nexusyyan/lunampv";
pub const CHECKSUMS_ASSET_NAME: &str = "SHA256SUMS.txt";
pub const DEFAULT_PROXY_PREFIXES: &[&str] = &["https://gh-proxy.com/"];

/// Supported desktop update targets matching `.github/workflows/release.yml`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum UpdateTarget {
    MacosArm64,
    MacosX86_64,
    WindowsX64Portable,
}

impl UpdateTarget {
    /// Detects the active target for the current compiled binary.
    pub fn current() -> Option<Self> {
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        {
            Some(Self::MacosArm64)
        }
        #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
        {
            Some(Self::MacosX86_64)
        }
        #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
        {
            Some(Self::WindowsX64Portable)
        }
        #[cfg(not(any(
            all(target_os = "macos", target_arch = "aarch64"),
            all(target_os = "macos", target_arch = "x86_64"),
            all(target_os = "windows", target_arch = "x86_64"),
        )))]
        {
            None
        }
    }

    pub fn is_macos(self) -> bool {
        matches!(self, Self::MacosArm64 | Self::MacosX86_64)
    }

    pub fn is_windows(self) -> bool {
        matches!(self, Self::WindowsX64Portable)
    }

    /// Returns the exact release ZIP filename expected for `version` (with or without leading `v`).
    pub fn expected_asset_name(self, version: &str) -> String {
        let ver = normalize_version(version)
            .unwrap_or_else(|_| version.trim().trim_start_matches(['v', 'V']).to_string());
        match self {
            Self::MacosArm64 => format!("LunaMPV-v{ver}-macos-arm64.zip"),
            Self::MacosX86_64 => format!("LunaMPV-v{ver}-macos-x86_64.zip"),
            Self::WindowsX64Portable => format!("LunaMPV-v{ver}-windows-x64-portable.zip"),
        }
    }

    /// Returns the manual installer filename (e.g. macOS `.dmg`) for reference/fallback.
    pub fn expected_manual_asset_name(self, version: &str) -> String {
        let ver = normalize_version(version)
            .unwrap_or_else(|_| version.trim().trim_start_matches(['v', 'V']).to_string());
        match self {
            Self::MacosArm64 => format!("LunaMPV-v{ver}-macos-arm64.dmg"),
            Self::MacosX86_64 => format!("LunaMPV-v{ver}-macos-x86_64.dmg"),
            Self::WindowsX64Portable => format!("LunaMPV-v{ver}-windows-x64-portable.zip"),
        }
    }
}

/// Result of inspecting the current runtime location for in-app atomic swap feasibility.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstallCapability {
    pub in_app_update_supported: bool,
    pub reason: Option<String>,
    pub install_root: Option<PathBuf>,
    pub requires_elevation: bool,
}

/// Validates that an external release/changelog URL belongs strictly to the canonical repository.
pub fn is_allowed_release_url(url: &str, allowed_prefix: &str) -> bool {
    let Ok(parsed) = Url::parse(url) else {
        return false;
    };
    if parsed.scheme() != "https" {
        return false;
    }
    let normalized_prefix = allowed_prefix.trim_end_matches('/');
    url == normalized_prefix || url.starts_with(&format!("{normalized_prefix}/"))
}

/// Resolves the enclosing `*.app` bundle root from an executable path inside `Contents/MacOS/`.
pub fn resolve_macos_app_bundle(exe_path: &Path) -> Option<PathBuf> {
    let macos_dir = exe_path.parent()?;
    if macos_dir.file_name().and_then(|s| s.to_str()) != Some("MacOS") {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name().and_then(|s| s.to_str()) != Some("Contents") {
        return None;
    }
    let app_dir = contents_dir.parent()?;
    let ext = app_dir.extension().and_then(|s| s.to_str())?;
    if ext.eq_ignore_ascii_case("app") {
        Some(app_dir.to_path_buf())
    } else {
        None
    }
}

/// Detects macOS App Translocation paths (e.g. `/private/var/folders/.../AppTranslocation/...`).
pub fn is_macos_translocated(path: &Path) -> bool {
    let s = path.to_string_lossy();
    s.contains("/AppTranslocation/") || s.contains("\\AppTranslocation\\")
}

/// Probes directory writability by creating and removing a temporary probe file.
pub fn probe_directory_writable(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    let probe = dir.join(format!(".lunampv-write-probe-{}", Uuid::new_v4().simple()));
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// Inspects an executable path and target platform to determine if in-app atomic swap is supported.
pub fn detect_install_capability(exe_path: &Path, target: UpdateTarget) -> InstallCapability {
    match target {
        UpdateTarget::MacosArm64 | UpdateTarget::MacosX86_64 => {
            if is_macos_translocated(exe_path) {
                return InstallCapability {
                    in_app_update_supported: false,
                    reason: Some(
                        "App is running under macOS App Translocation. Move LunaMPV.app to /Applications to enable one-click in-app updates."
                            .into(),
                    ),
                    install_root: resolve_macos_app_bundle(exe_path),
                    requires_elevation: false,
                };
            }
            let Some(app_root) = resolve_macos_app_bundle(exe_path) else {
                return InstallCapability {
                    in_app_update_supported: false,
                    reason: Some(
                        "Not running inside a packaged LunaMPV.app bundle.".into(),
                    ),
                    install_root: None,
                    requires_elevation: false,
                };
            };
            let parent = app_root.parent();
            let writable = parent.map(probe_directory_writable).unwrap_or(false);
            if !writable {
                return InstallCapability {
                    in_app_update_supported: false,
                    reason: Some(
                        "Application directory is read-only (such as a mounted DMG). Move LunaMPV.app to /Applications to enable in-app updates."
                            .into(),
                    ),
                    install_root: Some(app_root),
                    requires_elevation: false,
                };
            }
            InstallCapability {
                in_app_update_supported: true,
                reason: None,
                install_root: Some(app_root),
                requires_elevation: false,
            }
        }
        UpdateTarget::WindowsX64Portable => {
            let Some(install_dir) = exe_path.parent().map(Path::to_path_buf) else {
                return InstallCapability {
                    in_app_update_supported: false,
                    reason: Some("Unable to determine install directory.".into()),
                    install_root: None,
                    requires_elevation: false,
                };
            };
            let writable = probe_directory_writable(&install_dir);
            InstallCapability {
                in_app_update_supported: true,
                reason: None,
                install_root: Some(install_dir),
                requires_elevation: !writable,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn generates_exact_release_asset_names() {
        assert_eq!(
            UpdateTarget::MacosArm64.expected_asset_name("v0.2.0"),
            "LunaMPV-v0.2.0-macos-arm64.zip"
        );
        assert_eq!(
            UpdateTarget::MacosArm64.expected_manual_asset_name("0.2.0"),
            "LunaMPV-v0.2.0-macos-arm64.dmg"
        );
        assert_eq!(
            UpdateTarget::MacosX86_64.expected_asset_name("0.2.0"),
            "LunaMPV-v0.2.0-macos-x86_64.zip"
        );
        assert_eq!(
            UpdateTarget::WindowsX64Portable.expected_asset_name("v0.2.0"),
            "LunaMPV-v0.2.0-windows-x64-portable.zip"
        );
    }

    #[test]
    fn validates_canonical_release_url_allowlist() {
        assert!(is_allowed_release_url(
            "https://github.com/Nexusyyan/lunampv/releases/tag/v0.2.0",
            GITHUB_REPO_WEB_PREFIX
        ));
        assert!(is_allowed_release_url(
            "https://github.com/Nexusyyan/lunampv",
            GITHUB_REPO_WEB_PREFIX
        ));
        assert!(!is_allowed_release_url(
            "https://github.com/Nexusyyan/lunampv-evil/releases",
            GITHUB_REPO_WEB_PREFIX
        ));
        assert!(!is_allowed_release_url(
            "http://github.com/Nexusyyan/lunampv/releases",
            GITHUB_REPO_WEB_PREFIX
        ));
        assert!(!is_allowed_release_url(
            "https://evil.example.com/lunampv",
            GITHUB_REPO_WEB_PREFIX
        ));
    }

    #[test]
    fn detects_macos_bundle_and_translocation() {
        let translocated = Path::new(
            "/private/var/folders/xx/yy/T/AppTranslocation/1234/d/LunaMPV.app/Contents/MacOS/lunampv",
        );
        assert!(is_macos_translocated(translocated));
        let cap = detect_install_capability(translocated, UpdateTarget::MacosArm64);
        assert!(!cap.in_app_update_supported);
        assert!(cap.reason.unwrap_or_default().contains("Translocation"));

        let tmp = TempDir::new().expect("tempdir");
        let exe = tmp.path().join("LunaMPV.app/Contents/MacOS/lunampv");
        std::fs::create_dir_all(exe.parent().expect("parent")).expect("mkdir");
        std::fs::write(&exe, b"bin").expect("write");

        let ok_cap = detect_install_capability(&exe, UpdateTarget::MacosArm64);
        assert!(ok_cap.in_app_update_supported);
        assert_eq!(ok_cap.install_root, Some(tmp.path().join("LunaMPV.app")));
    }
}
