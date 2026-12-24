use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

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
pub const DEFAULT_PROXY_PREFIXES: &[&str] = &[];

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

/// Detects an enabled OS-level system proxy (macOS `scutil --proxy` or Windows HKCU
/// Internet Settings `ProxyEnable`/`ProxyServer`) or standard proxy environment variables.
pub fn detect_system_proxy() -> Option<String> {
    if let Some(os_proxy) = detect_os_system_proxy() {
        return Some(os_proxy);
    }
    for var in [
        "HTTPS_PROXY",
        "https_proxy",
        "ALL_PROXY",
        "all_proxy",
        "HTTP_PROXY",
        "http_proxy",
    ] {
        if let Ok(raw) = std::env::var(var)
            && let Some(normalized) = normalize_proxy_url(&raw)
        {
            return Some(normalized);
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn detect_os_system_proxy() -> Option<String> {
    let output = Command::new("scutil")
        .arg("--proxy")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    parse_macos_scutil_proxy(&text)
}

#[cfg(target_os = "windows")]
fn detect_os_system_proxy() -> Option<String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings";

    let enable_out = Command::new("reg")
        .args(["query", KEY, "/v", "ProxyEnable"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !enable_out.status.success() {
        return None;
    }
    let enable_text = String::from_utf8_lossy(&enable_out.stdout);
    if !parse_windows_reg_proxy_enabled(&enable_text) {
        return None;
    }

    let server_out = Command::new("reg")
        .args(["query", KEY, "/v", "ProxyServer"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !server_out.status.success() {
        return None;
    }
    let server_text = String::from_utf8_lossy(&server_out.stdout);
    let raw_server = parse_windows_reg_sz_value(&server_text, "ProxyServer")?;
    normalize_windows_proxy_server(&raw_server)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn detect_os_system_proxy() -> Option<String> {
    let _ = (Command::new, Stdio::null);
    None
}

fn normalize_proxy_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let candidate = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    };
    let parsed = Url::parse(&candidate).ok()?;
    match parsed.scheme() {
        "http" | "https" | "socks5" | "socks5h" | "socks4" => {
            Some(parsed.as_str().trim_end_matches('/').to_string())
        }
        _ => None,
    }
}

/// Parses `scutil --proxy` output on macOS and returns the preferred proxy URL
/// (`https` -> `http` -> `socks5`).
pub fn parse_macos_scutil_proxy(output: &str) -> Option<String> {
    let mut map = std::collections::HashMap::<String, String>::new();
    for line in output.lines() {
        if let Some((k, v)) = line.split_once(':') {
            map.insert(k.trim().to_string(), v.trim().to_string());
        }
    }

    let check_pair = |enable_key: &str, host_key: &str, port_key: &str, scheme: &str| {
        if map.get(enable_key).map(String::as_str) != Some("1") {
            return None;
        }
        let host = map.get(host_key)?.trim();
        let port = map.get(port_key)?.trim();
        if host.is_empty() || port.is_empty() || port == "0" {
            return None;
        }
        normalize_proxy_url(&format!("{scheme}://{host}:{port}"))
    };

    check_pair("HTTPSEnable", "HTTPSProxy", "HTTPSPort", "http")
        .or_else(|| check_pair("HTTPEnable", "HTTPProxy", "HTTPPort", "http"))
        .or_else(|| check_pair("SOCKSEnable", "SOCKSProxy", "SOCKSPort", "socks5h"))
}

/// Parses Windows `reg query ... /v ProxyEnable` output.
pub fn parse_windows_reg_proxy_enabled(output: &str) -> bool {
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.to_ascii_lowercase().starts_with("proxyenable")
            && let Some(val) = trimmed.split_whitespace().last()
        {
            return val == "0x1" || val == "1";
        }
    }
    false
}

/// Extracts a `REG_SZ` value string from `reg query` output.
pub fn parse_windows_reg_sz_value(output: &str, value_name: &str) -> Option<String> {
    let needle = value_name.to_ascii_lowercase();
    for line in output.lines() {
        let trimmed = line.trim();
        if !trimmed.to_ascii_lowercase().starts_with(&needle) {
            continue;
        }
        if let Some((_, rest)) = trimmed.split_once("REG_SZ") {
            let val = rest.trim();
            if !val.is_empty() {
                return Some(val.to_string());
            }
        }
    }
    None
}

/// Normalizes Windows `ProxyServer` syntax (`host:port`, `http=h1:p1;https=h2:p2`, `socks=h:p`)
/// into a standard proxy URL suitable for `reqwest::Proxy`.
pub fn normalize_windows_proxy_server(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if !trimmed.contains('=') {
        return normalize_proxy_url(trimmed);
    }

    let mut https_val = None;
    let mut http_val = None;
    let mut socks_val = None;

    for part in trimmed.split(';') {
        let part = part.trim();
        if let Some((proto, addr)) = part.split_once('=') {
            let addr = addr.trim();
            if addr.is_empty() {
                continue;
            }
            match proto.trim().to_ascii_lowercase().as_str() {
                "https" => https_val = Some(addr.to_string()),
                "http" => http_val = Some(addr.to_string()),
                "socks" | "socks5" => socks_val = Some(addr.to_string()),
                _ => {}
            }
        }
    }

    if let Some(addr) = https_val.or(http_val) {
        return normalize_proxy_url(&addr);
    }
    if let Some(addr) = socks_val {
        if addr.contains("://") {
            return normalize_proxy_url(&addr);
        }
        return normalize_proxy_url(&format!("socks5h://{addr}"));
    }
    None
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

    #[test]
    fn parses_macos_scutil_proxy_and_windows_proxy_server_formats() {
        let scutil_https = r#"
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7891
  HTTPSProxy : 127.0.0.1
}
"#;
        assert_eq!(
            parse_macos_scutil_proxy(scutil_https).as_deref(),
            Some("http://127.0.0.1:7891")
        );

        let scutil_disabled = r#"
<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 0
  SOCKSEnable : 0
}
"#;
        assert_eq!(parse_macos_scutil_proxy(scutil_disabled), None);

        let scutil_socks = r#"
<dictionary> {
  SOCKSEnable : 1
  SOCKSPort : 1080
  SOCKSProxy : 127.0.0.1
}
"#;
        assert_eq!(
            parse_macos_scutil_proxy(scutil_socks).as_deref(),
            Some("socks5h://127.0.0.1:1080")
        );

        assert_eq!(
            normalize_windows_proxy_server("127.0.0.1:7890").as_deref(),
            Some("http://127.0.0.1:7890")
        );
        assert_eq!(
            normalize_windows_proxy_server("http=127.0.0.1:8080;https=127.0.0.1:8443").as_deref(),
            Some("http://127.0.0.1:8443")
        );
        assert_eq!(
            normalize_windows_proxy_server("socks=127.0.0.1:1080").as_deref(),
            Some("socks5h://127.0.0.1:1080")
        );
        assert!(parse_windows_reg_proxy_enabled(
            "    ProxyEnable    REG_DWORD    0x1\n"
        ));
        assert!(!parse_windows_reg_proxy_enabled(
            "    ProxyEnable    REG_DWORD    0x0\n"
        ));
        assert_eq!(
            parse_windows_reg_sz_value(
                "    ProxyServer    REG_SZ    127.0.0.1:7890\n",
                "ProxyServer"
            )
            .as_deref(),
            Some("127.0.0.1:7890")
        );
    }

    #[test]
    fn detects_windows_portable_install_capability_and_elevation() {
        let tmp = TempDir::new().expect("tempdir");
        let exe = tmp.path().join("lunampv.exe");
        std::fs::write(&exe, b"bin").expect("write");

        let cap = detect_install_capability(&exe, UpdateTarget::WindowsX64Portable);
        assert!(cap.in_app_update_supported);
        assert_eq!(cap.install_root, Some(tmp.path().to_path_buf()));
        assert!(!cap.requires_elevation);
    }
}
