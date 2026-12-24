use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use chrono::Utc;
use futures_util::StreamExt;
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;
use uuid::Uuid;

use crate::checksum::{lookup_sha256, verify_file_sha256};
use crate::error::{UpdaterError, UpdaterResult};
use crate::notes::{FormattedReleaseNotes, parse_release_notes};
use crate::platform::{
    CHECKSUMS_ASSET_NAME, DEFAULT_PROXY_PREFIXES, GITHUB_API_LATEST_URL, GITHUB_REPO_WEB_PREFIX,
    UpdateTarget, detect_install_capability, detect_system_proxy, is_allowed_release_url,
};
use crate::swap::{APPLY_RESULT_FILE_NAME, UpdatePlan, spawn_detached_helper};
use crate::verify::{
    DEFAULT_MIN_BINARY_BYTES, MachoArch, PeArch, ZipLimits, extract_zip_safe,
    validate_macos_app_bundle, validate_pe_binary, validate_staged_payload,
};
use crate::version::{is_newer_version, normalize_version};

const API_TIMEOUT_SECS: u64 = 15;
const DOWNLOAD_TIMEOUT_SECS: u64 = 300;
const MAX_DOWNLOAD_BYTES: u64 = 512 * 1024 * 1024;

/// Explicit state machine stages emitted via `UpdateProgress`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum UpdateStage {
    Idle,
    Checking,
    Downloading,
    Verifying,
    Extracting,
    ReadyToRestart,
    Restarting,
    Failed,
}

/// Progress snapshot emitted to frontend listeners (`updater-progress` Tauri event).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateProgress {
    pub stage: UpdateStage,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub percent: f64,
    pub message: String,
}

/// Structured result of checking GitHub Releases for a newer LunaMPV build.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: Option<String>,
    pub latest_tag: Option<String>,
    pub update_available: bool,
    pub no_release_yet: bool,
    pub release_url: Option<String>,
    pub release_notes_raw: String,
    pub release_notes: FormattedReleaseNotes,
    pub asset_name: Option<String>,
    pub asset_download_url: Option<String>,
    pub asset_size: Option<u64>,
    pub checksums_url: Option<String>,
    pub in_app_update_supported: bool,
    pub unsupported_reason: Option<String>,
    pub checked_at: String,
}

/// Verified, extracted update payload staged on disk ready for atomic swap.
#[derive(Debug, Clone)]
pub struct StagedUpdate {
    pub version: String,
    pub tag: String,
    pub staging_dir: PathBuf,
    pub payload_root: PathBuf,
    pub verified_sha256: String,
}

/// Configuration for `Updater`.
#[derive(Debug, Clone)]
pub struct UpdaterConfig {
    pub current_version: String,
    pub api_url: String,
    pub allowed_web_prefix: String,
    pub proxy_fallback_enabled: bool,
    pub proxy_prefixes: Vec<String>,
    pub staging_root: PathBuf,
    pub data_dir: PathBuf,
    pub target: UpdateTarget,
    pub executable_path: Option<PathBuf>,
    pub verify_codesign: bool,
    pub min_binary_bytes: u64,
}

impl UpdaterConfig {
    /// Creates a default production configuration for `Nexusyyan/lunampv`.
    pub fn for_app(current_version: impl Into<String>, data_dir: PathBuf) -> Self {
        let staging_root = data_dir.join("updater-staging");
        let target = UpdateTarget::current().unwrap_or(UpdateTarget::MacosArm64);
        let executable_path = std::env::current_exe().ok();
        Self {
            current_version: current_version.into(),
            api_url: GITHUB_API_LATEST_URL.to_string(),
            allowed_web_prefix: GITHUB_REPO_WEB_PREFIX.to_string(),
            proxy_fallback_enabled: false,
            proxy_prefixes: DEFAULT_PROXY_PREFIXES
                .iter()
                .map(|s| (*s).to_string())
                .collect(),
            staging_root,
            data_dir,
            target,
            executable_path,
            verify_codesign: cfg!(target_os = "macos"),
            min_binary_bytes: DEFAULT_MIN_BINARY_BYTES,
        }
    }
}

#[derive(Debug, Deserialize)]
struct GithubRelease {
    tag_name: String,
    #[serde(default)]
    html_url: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    assets: Vec<GithubAsset>,
}

#[derive(Debug, Deserialize)]
struct GithubAsset {
    name: String,
    browser_download_url: String,
    #[serde(default)]
    size: u64,
}

struct ReentrancyGuard {
    flag: Arc<AtomicBool>,
}

impl ReentrancyGuard {
    fn acquire(flag: &Arc<AtomicBool>) -> UpdaterResult<Self> {
        if flag
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err(UpdaterError::AlreadyInProgress);
        }
        Ok(Self {
            flag: Arc::clone(flag),
        })
    }
}

impl Drop for ReentrancyGuard {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::SeqCst);
    }
}

/// Cross-platform GitHub Releases self-updater with re-entrancy lock, cancellation,
/// proxy-fallback chain, mandatory `SHA256SUMS.txt` verification, and binary validation.
pub struct Updater {
    config: UpdaterConfig,
    in_progress: Arc<AtomicBool>,
    cancelled: Arc<AtomicBool>,
}

impl Updater {
    pub fn new(config: UpdaterConfig) -> Self {
        Self {
            config,
            in_progress: Arc::new(AtomicBool::new(false)),
            cancelled: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn config(&self) -> &UpdaterConfig {
        &self.config
    }

    /// Signals an active download/staging operation to cancel cleanly.
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }

    /// Returns `true` if a download/apply operation is currently running.
    pub fn is_in_progress(&self) -> bool {
        self.in_progress.load(Ordering::SeqCst)
    }

    /// Queries GitHub Releases latest endpoint with ordered `system_proxy -> direct` fallback
    /// and SemVer comparison. Treats HTTP 404 cleanly as `no_release_yet: true`.
    pub async fn check(&self) -> UpdaterResult<UpdateCheckResult> {
        self.check_with_proxy(true).await
    }

    /// Queries GitHub Releases latest endpoint, allowing callers to bypass OS system proxy
    /// when `use_proxy` is `false`.
    pub async fn check_with_proxy(&self, use_proxy: bool) -> UpdaterResult<UpdateCheckResult> {
        let checked_at = Utc::now().to_rfc3339();
        let capability = self
            .config
            .executable_path
            .as_deref()
            .map(|p| detect_install_capability(p, self.config.target));

        let (in_app_update_supported, unsupported_reason) = match capability {
            Some(cap) => (cap.in_app_update_supported, cap.reason),
            None => (
                false,
                Some("Unable to resolve current executable location.".into()),
            ),
        };

        let (status, body) = self
            .fetch_text_with_fallback(&self.config.api_url, true, use_proxy)
            .await?;

        if status == StatusCode::NOT_FOUND {
            return Ok(UpdateCheckResult {
                current_version: self.config.current_version.clone(),
                latest_version: None,
                latest_tag: None,
                update_available: false,
                no_release_yet: true,
                release_url: Some(format!("{}/releases", self.config.allowed_web_prefix)),
                release_notes_raw: String::new(),
                release_notes: FormattedReleaseNotes::default(),
                asset_name: None,
                asset_download_url: None,
                asset_size: None,
                checksums_url: None,
                in_app_update_supported,
                unsupported_reason,
                checked_at,
            });
        }

        if !status.is_success() {
            return Err(UpdaterError::Network(format!(
                "release check returned HTTP {}",
                status.as_u16()
            )));
        }

        let release: GithubRelease = serde_json::from_str(&body)?;
        let latest_version = normalize_version(&release.tag_name)?;
        let update_available = is_newer_version(&self.config.current_version, &latest_version)?;

        let expected_asset = self.config.target.expected_asset_name(&latest_version);
        let matched_asset = release.assets.iter().find(|a| a.name == expected_asset);
        let checksums_asset = release
            .assets
            .iter()
            .find(|a| a.name == CHECKSUMS_ASSET_NAME);

        let safe_release_url = if is_allowed_release_url(
            &release.html_url,
            &self.config.allowed_web_prefix,
        ) {
            Some(release.html_url)
        } else {
            Some(format!(
                "{}/releases/tag/{}",
                self.config.allowed_web_prefix, release.tag_name
            ))
        };

        let raw_notes = release.body.unwrap_or_default();
        let release_notes = parse_release_notes(&raw_notes);

        Ok(UpdateCheckResult {
            current_version: self.config.current_version.clone(),
            latest_version: Some(latest_version),
            latest_tag: Some(release.tag_name),
            update_available,
            no_release_yet: false,
            release_url: safe_release_url,
            release_notes_raw: raw_notes,
            release_notes,
            asset_name: matched_asset.map(|a| a.name.clone()),
            asset_download_url: matched_asset.map(|a| a.browser_download_url.clone()),
            asset_size: matched_asset.map(|a| a.size),
            checksums_url: checksums_asset.map(|a| a.browser_download_url.clone()),
            in_app_update_supported,
            unsupported_reason,
            checked_at,
        })
    }

    /// Downloads the release archive and `SHA256SUMS.txt`, strictly verifies SHA-256 before
    /// extracting, extracts safely into a staging directory, and validates Mach-O / PE integrity.
    pub async fn download_and_stage<F>(
        &self,
        check: &UpdateCheckResult,
        on_progress: F,
    ) -> UpdaterResult<StagedUpdate>
    where
        F: Fn(UpdateProgress) + Send + Sync,
    {
        self.download_and_stage_with_proxy(check, true, on_progress)
            .await
    }

    pub async fn download_and_stage_with_proxy<F>(
        &self,
        check: &UpdateCheckResult,
        use_proxy: bool,
        on_progress: F,
    ) -> UpdaterResult<StagedUpdate>
    where
        F: Fn(UpdateProgress) + Send + Sync,
    {
        let _guard = ReentrancyGuard::acquire(&self.in_progress)?;
        self.cancelled.store(false, Ordering::SeqCst);

        let result = self
            .download_and_stage_inner(check, use_proxy, &on_progress)
            .await;
        if let Err(ref err) = result {
            on_progress(UpdateProgress {
                stage: UpdateStage::Failed,
                downloaded_bytes: 0,
                total_bytes: check.asset_size,
                percent: 0.0,
                message: err.to_string(),
            });
        }
        result
    }

    /// Performs `download_and_stage`, re-verifies the staged executable header, writes an
    /// `UpdatePlan`, and spawns a detached `--apply-update --plan <path>` helper binary so the
    /// caller can exit immediately for atomic replacement, automatic rollback, and relaunch.
    pub async fn download_and_apply<F>(
        &self,
        check: &UpdateCheckResult,
        on_progress: F,
    ) -> UpdaterResult<PathBuf>
    where
        F: Fn(UpdateProgress) + Send + Sync,
    {
        self.download_and_apply_with_proxy(check, true, on_progress)
            .await
    }

    pub async fn download_and_apply_with_proxy<F>(
        &self,
        check: &UpdateCheckResult,
        use_proxy: bool,
        on_progress: F,
    ) -> UpdaterResult<PathBuf>
    where
        F: Fn(UpdateProgress) + Send + Sync,
    {
        let exe_path = self.config.executable_path.as_deref().ok_or_else(|| {
            UpdaterError::UnsupportedEnvironment("missing current executable path".into())
        })?;
        let cap = detect_install_capability(exe_path, self.config.target);
        if !cap.in_app_update_supported {
            return Err(UpdaterError::UnsupportedEnvironment(
                cap.reason
                    .unwrap_or_else(|| "in-app update unsupported in current location".into()),
            ));
        }
        let target_root = cap.install_root.ok_or_else(|| {
            UpdaterError::UnsupportedEnvironment("unable to resolve install root".into())
        })?;

        let staged = self
            .download_and_stage_with_proxy(check, use_proxy, &on_progress)
            .await?;

        // Re-verify staged executable header immediately before spawning the detached helper.
        match self.config.target {
            UpdateTarget::MacosArm64 => validate_macos_app_bundle(
                &staged.payload_root,
                MachoArch::Arm64,
                self.config.min_binary_bytes,
                self.config.verify_codesign,
            )?,
            UpdateTarget::MacosX86_64 => validate_macos_app_bundle(
                &staged.payload_root,
                MachoArch::X86_64,
                self.config.min_binary_bytes,
                self.config.verify_codesign,
            )?,
            UpdateTarget::WindowsX64Portable => validate_pe_binary(
                &staged.payload_root.join("lunampv.exe"),
                PeArch::X86_64,
                self.config.min_binary_bytes,
            )?,
        }

        on_progress(UpdateProgress {
            stage: UpdateStage::Restarting,
            downloaded_bytes: check.asset_size.unwrap_or(0),
            total_bytes: check.asset_size,
            percent: 100.0,
            message: format!("Applying LunaMPV v{} and restarting...", staged.version),
        });

        let plan = UpdatePlan {
            parent_pid: std::process::id(),
            target: self.config.target,
            target_root,
            staged_root: staged.payload_root,
            executable_path: exe_path.to_path_buf(),
            result_file: self.config.data_dir.join(APPLY_RESULT_FILE_NAME),
            from_version: self.config.current_version.clone(),
            to_version: staged.version,
            to_tag: staged.tag,
            relaunch: true,
            requires_elevation: cap.requires_elevation,
            cleanup_dir: Some(staged.staging_dir.clone()),
        };

        spawn_detached_helper(&plan, &staged.staging_dir)
    }

    async fn download_and_stage_inner<F>(
        &self,
        check: &UpdateCheckResult,
        use_proxy: bool,
        on_progress: &F,
    ) -> UpdaterResult<StagedUpdate>
    where
        F: Fn(UpdateProgress) + Send + Sync,
    {
        let version = check
            .latest_version
            .clone()
            .ok_or_else(|| UpdaterError::MissingAsset("no latest version available".into()))?;
        let tag = check
            .latest_tag
            .clone()
            .unwrap_or_else(|| format!("v{version}"));
        let asset_name = check.asset_name.clone().ok_or_else(|| {
            UpdaterError::MissingAsset(format!(
                "no release asset for target {:?}",
                self.config.target
            ))
        })?;
        let asset_url = check.asset_download_url.clone().ok_or_else(|| {
            UpdaterError::MissingAsset(format!("missing download url for '{asset_name}'"))
        })?;
        let checksums_url = check.checksums_url.clone().ok_or_else(|| {
            UpdaterError::MissingAsset(format!("release is missing {CHECKSUMS_ASSET_NAME}"))
        })?;

        std::fs::create_dir_all(&self.config.staging_root)?;
        let staging_dir = self
            .config
            .staging_root
            .join(format!("v{version}-{}", Uuid::new_v4().simple()));
        std::fs::create_dir_all(&staging_dir)?;

        let work = async {
            self.ensure_not_cancelled()?;

            on_progress(UpdateProgress {
                stage: UpdateStage::Downloading,
                downloaded_bytes: 0,
                total_bytes: check.asset_size,
                percent: 0.0,
                message: format!("Fetching {CHECKSUMS_ASSET_NAME}..."),
            });

            let (sum_status, sums_text) = self
                .fetch_text_with_fallback(&checksums_url, false, use_proxy)
                .await?;
            if !sum_status.is_success() {
                return Err(UpdaterError::Network(format!(
                    "failed downloading {CHECKSUMS_ASSET_NAME}: HTTP {}",
                    sum_status.as_u16()
                )));
            }
            let expected_sha256 = lookup_sha256(&sums_text, &asset_name)?;

            let archive_path = staging_dir.join(&asset_name);
            let total_downloaded = self
                .download_file_with_fallback(
                    &asset_url,
                    &archive_path,
                    check.asset_size,
                    use_proxy,
                    on_progress,
                )
                .await?;

            self.ensure_not_cancelled()?;

            on_progress(UpdateProgress {
                stage: UpdateStage::Verifying,
                downloaded_bytes: total_downloaded,
                total_bytes: Some(total_downloaded),
                percent: 100.0,
                message: "Verifying SHA-256 checksum...".into(),
            });

            let verified_sha256 = verify_file_sha256(&archive_path, &expected_sha256)?;

            on_progress(UpdateProgress {
                stage: UpdateStage::Extracting,
                downloaded_bytes: total_downloaded,
                total_bytes: Some(total_downloaded),
                percent: 100.0,
                message: "Extracting and validating binary...".into(),
            });

            let extract_dir = staging_dir.join("extracted");
            extract_zip_safe(&archive_path, &extract_dir, ZipLimits::default())?;
            let payload_root = validate_staged_payload(
                &extract_dir,
                self.config.target,
                self.config.min_binary_bytes,
                self.config.verify_codesign,
            )?;

            // Remove downloaded zip archive once payload is verified and staged.
            let _ = std::fs::remove_file(&archive_path);

            on_progress(UpdateProgress {
                stage: UpdateStage::ReadyToRestart,
                downloaded_bytes: total_downloaded,
                total_bytes: Some(total_downloaded),
                percent: 100.0,
                message: format!("LunaMPV v{version} verified and ready to install."),
            });

            Ok(StagedUpdate {
                version,
                tag,
                staging_dir: staging_dir.clone(),
                payload_root,
                verified_sha256,
            })
        }
        .await;

        if work.is_err() {
            let _ = std::fs::remove_dir_all(&staging_dir);
        }
        work
    }

    fn ensure_not_cancelled(&self) -> UpdaterResult<()> {
        if self.cancelled.load(Ordering::SeqCst) {
            Err(UpdaterError::Cancelled)
        } else {
            Ok(())
        }
    }

    fn user_agent(&self) -> String {
        format!("LunaMPV/{}", self.config.current_version)
    }

    fn candidate_urls(&self, url: &str) -> Vec<String> {
        let mut urls = vec![url.to_string()];
        if self.config.proxy_fallback_enabled {
            for prefix in &self.config.proxy_prefixes {
                let trimmed = prefix.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let proxied = if trimmed.ends_with('/') {
                    format!("{trimmed}{url}")
                } else {
                    format!("{trimmed}/{url}")
                };
                urls.push(proxied);
            }
        }
        urls
    }

    fn build_clients(
        &self,
        url: &str,
        timeout_secs: u64,
        use_proxy: bool,
    ) -> UpdaterResult<Vec<reqwest::Client>> {
        let ua = self.user_agent();
        let direct_client = reqwest::Client::builder()
            .user_agent(&ua)
            .no_proxy()
            .timeout(Duration::from_secs(timeout_secs))
            .build()
            .map_err(|e| UpdaterError::Network(format!("http direct client error: {e}")))?;

        let is_loopback = url::Url::parse(url)
            .ok()
            .and_then(|u| {
                u.host_str()
                    .map(|h| h == "127.0.0.1" || h == "localhost" || h == "::1")
            })
            .unwrap_or(false);
        if is_loopback || !use_proxy {
            return Ok(vec![direct_client]);
        }

        // Ordered outbound fallback chain: system_proxy -> env_proxy -> direct.
        let mut clients = Vec::new();
        if let Some(sys_proxy_url) = detect_system_proxy()
            && let Ok(proxy) = reqwest::Proxy::all(&sys_proxy_url)
            && let Ok(sys_client) = reqwest::Client::builder()
                .user_agent(&ua)
                .proxy(proxy)
                .timeout(Duration::from_secs(timeout_secs))
                .build()
        {
            clients.push(sys_client);
        }

        if let Ok(env_proxy_client) = reqwest::Client::builder()
            .user_agent(&ua)
            .timeout(Duration::from_secs(timeout_secs))
            .build()
            && clients.is_empty()
        {
            clients.push(env_proxy_client);
        }

        clients.push(direct_client);
        Ok(clients)
    }

    async fn fetch_text_with_fallback(
        &self,
        url: &str,
        is_github_api: bool,
        use_proxy: bool,
    ) -> UpdaterResult<(StatusCode, String)> {
        let candidates = self.candidate_urls(url);
        let mut last_err = String::from("no outbound transport succeeded");

        for candidate in &candidates {
            let clients = self.build_clients(candidate, API_TIMEOUT_SECS, use_proxy)?;
            for client in &clients {
                let mut req = client.get(candidate);
                if is_github_api {
                    req = req.header("Accept", "application/vnd.github+json");
                }
                match req.send().await {
                    Ok(resp) => {
                        let status = resp.status();
                        if status == StatusCode::NOT_FOUND || status.is_success() {
                            let text = resp.text().await.map_err(|e| {
                                UpdaterError::Network(format!("failed reading body: {e}"))
                            })?;
                            return Ok((status, text));
                        }
                        last_err = format!("HTTP {} from {}", status.as_u16(), candidate);
                    }
                    Err(err) => {
                        tracing::debug!("updater transport error for {candidate}: {err}");
                        last_err = format!("{err}");
                    }
                }
            }
        }

        Err(UpdaterError::Network(last_err))
    }

    async fn download_file_with_fallback<F>(
        &self,
        url: &str,
        dest_path: &Path,
        hint_total: Option<u64>,
        use_proxy: bool,
        on_progress: &F,
    ) -> UpdaterResult<u64>
    where
        F: Fn(UpdateProgress) + Send + Sync,
    {
        let candidates = self.candidate_urls(url);
        let mut last_err = String::from("all download channels failed");

        for candidate in &candidates {
            let clients = self.build_clients(candidate, DOWNLOAD_TIMEOUT_SECS, use_proxy)?;
            for client in &clients {
                self.ensure_not_cancelled()?;
                let resp = match client.get(candidate).send().await {
                    Ok(r) if r.status().is_success() => r,
                    Ok(r) => {
                        last_err = format!("HTTP {} from {}", r.status().as_u16(), candidate);
                        continue;
                    }
                    Err(err) => {
                        last_err = err.to_string();
                        continue;
                    }
                };

                let total_bytes = resp.content_length().or(hint_total);
                if let Some(total) = total_bytes
                    && total > MAX_DOWNLOAD_BYTES
                {
                    return Err(UpdaterError::Network(format!(
                        "download size {total} exceeds limit {MAX_DOWNLOAD_BYTES}"
                    )));
                }

                let mut file = tokio::fs::File::create(dest_path).await?;
                let mut stream = resp.bytes_stream();
                let mut downloaded: u64 = 0;
                let mut last_reported: u64 = 0;
                let mut stream_err: Option<UpdaterError> = None;

                while let Some(chunk_res) = stream.next().await {
                    if self.cancelled.load(Ordering::SeqCst) {
                        stream_err = Some(UpdaterError::Cancelled);
                        break;
                    }
                    match chunk_res {
                        Ok(chunk) => {
                            downloaded = downloaded.saturating_add(chunk.len() as u64);
                            if downloaded > MAX_DOWNLOAD_BYTES {
                                stream_err = Some(UpdaterError::Network(
                                    "download exceeded maximum allowed size".into(),
                                ));
                                break;
                            }
                            if let Err(io_err) = file.write_all(&chunk).await {
                                stream_err = Some(UpdaterError::Io(io_err));
                                break;
                            }
                            if downloaded.saturating_sub(last_reported) >= 64 * 1024
                                || total_bytes.is_some_and(|t| downloaded >= t)
                            {
                                last_reported = downloaded;
                                let percent = match total_bytes {
                                    Some(t) if t > 0 => {
                                        ((downloaded as f64 / t as f64) * 100.0).clamp(0.0, 100.0)
                                    }
                                    _ => 0.0,
                                };
                                on_progress(UpdateProgress {
                                    stage: UpdateStage::Downloading,
                                    downloaded_bytes: downloaded,
                                    total_bytes,
                                    percent,
                                    message: format!("Downloading update ({percent:.0}%)..."),
                                });
                            }
                        }
                        Err(err) => {
                            stream_err = Some(UpdaterError::Network(err.to_string()));
                            break;
                        }
                    }
                }

                if let Some(err) = stream_err {
                    let _ = tokio::fs::remove_file(dest_path).await;
                    if matches!(err, UpdaterError::Cancelled) {
                        return Err(err);
                    }
                    last_err = err.to_string();
                    continue;
                }

                file.flush().await?;
                return Ok(downloaded);
            }
        }

        Err(UpdaterError::Network(last_err))
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::io::Write;
    use std::sync::Mutex;

    use sha2::{Digest, Sha256};
    use tempfile::TempDir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use zip::write::SimpleFileOptions;

    use super::*;
    use crate::verify::test_fixtures::{synthetic_macho64, synthetic_pe};

    async fn start_mock_server(
        routes: HashMap<String, (u16, String, Vec<u8>)>,
    ) -> (u16, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let routes = Arc::new(routes);

        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let routes = Arc::clone(&routes);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|l| l.split_whitespace().nth(1))
                        .unwrap_or("/");
                    if let Some((status, content_type, body)) = routes.get(path) {
                        let status_text = match *status {
                            200 => "OK",
                            404 => "Not Found",
                            _ => "Error",
                        };
                        let header = format!(
                            "HTTP/1.1 {status} {status_text}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = stream.write_all(header.as_bytes()).await;
                        let _ = stream.write_all(body).await;
                    } else {
                        let body = b"not found";
                        let header = format!(
                            "HTTP/1.1 404 Not Found\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = stream.write_all(header.as_bytes()).await;
                        let _ = stream.write_all(body).await;
                    }
                });
            }
        });

        (port, handle)
    }

    fn build_zip_bytes(files: &[(&str, &[u8])]) -> Vec<u8> {
        let cursor = std::io::Cursor::new(Vec::new());
        let mut writer = zip::ZipWriter::new(cursor);
        let opts = SimpleFileOptions::default();
        for (name, data) in files {
            writer.start_file(*name, opts).expect("start");
            writer.write_all(data).expect("write");
        }
        writer.finish().expect("finish").into_inner()
    }

    #[tokio::test]
    async fn handles_404_as_no_release_yet() {
        let tmp = TempDir::new().expect("tempdir");
        let (port, handle) = start_mock_server(HashMap::new()).await;

        let mut cfg = UpdaterConfig::for_app("0.1.0", tmp.path().to_path_buf());
        cfg.api_url = format!("http://127.0.0.1:{port}/repos/Nexusyyan/lunampv/releases/latest");
        cfg.proxy_fallback_enabled = false;

        let updater = Updater::new(cfg);
        let res = updater.check().await.expect("check 404");
        assert!(res.no_release_yet);
        assert!(!res.update_available);
        handle.abort();
    }

    #[tokio::test]
    async fn end_to_end_macos_check_download_sha256_and_macho_validation() {
        let tmp = TempDir::new().expect("tempdir");
        let macho = synthetic_macho64(0x0100_000C, 2048);
        let zip_bytes = build_zip_bytes(&[
            ("LunaMPV.app/Contents/Info.plist", b"<plist></plist>"),
            ("LunaMPV.app/Contents/MacOS/lunampv", &macho),
        ]);
        let sha = hex::encode(Sha256::digest(&zip_bytes));
        let asset_name = "LunaMPV-v0.2.0-macos-arm64.zip";
        let sums_txt = format!("{sha}  {asset_name}\n");

        // Reserve port first by starting mock server after building JSON via a helper listener.
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        drop(listener);

        let release_json = serde_json::json!({
            "tag_name": "v0.2.0",
            "html_url": "https://github.com/Nexusyyan/lunampv/releases/tag/v0.2.0",
            "body": "### Features\n- Faster playback\n\n### Downloads\n| A | B |\n",
            "assets": [
                {
                    "name": asset_name,
                    "browser_download_url": format!("http://127.0.0.1:{port}/download/{asset_name}"),
                    "size": zip_bytes.len()
                },
                {
                    "name": "SHA256SUMS.txt",
                    "browser_download_url": format!("http://127.0.0.1:{port}/download/SHA256SUMS.txt"),
                    "size": sums_txt.len()
                }
            ]
        });

        let mut routes: HashMap<String, (u16, String, Vec<u8>)> = HashMap::new();
        routes.insert(
            "/latest".into(),
            (
                200,
                "application/json".into(),
                serde_json::to_vec(&release_json).expect("json"),
            ),
        );
        routes.insert(
            format!("/download/{asset_name}"),
            (200, "application/zip".into(), zip_bytes),
        );
        routes.insert(
            "/download/SHA256SUMS.txt".into(),
            (200, "text/plain".into(), sums_txt.into_bytes()),
        );

        // Bind exact reserved port.
        let listener = TcpListener::bind(("127.0.0.1", port)).await.expect("rebind");
        let routes = Arc::new(routes);
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let routes = Arc::clone(&routes);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|l| l.split_whitespace().nth(1))
                        .unwrap_or("/");
                    if let Some((status, ct, body)) = routes.get(path) {
                        let hdr = format!(
                            "HTTP/1.1 {status} OK\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = stream.write_all(hdr.as_bytes()).await;
                        let _ = stream.write_all(body).await;
                    }
                });
            }
        });

        let mut cfg = UpdaterConfig::for_app("0.1.0", tmp.path().to_path_buf());
        cfg.api_url = format!("http://127.0.0.1:{port}/latest");
        cfg.proxy_fallback_enabled = false;
        cfg.target = UpdateTarget::MacosArm64;
        cfg.verify_codesign = false;
        cfg.min_binary_bytes = 512;

        let updater = Updater::new(cfg);
        let check = updater.check().await.expect("check");
        assert!(check.update_available);
        assert_eq!(check.latest_version.as_deref(), Some("0.2.0"));
        assert!(check.release_notes.has_changelog);

        let stages = Arc::new(Mutex::new(Vec::new()));
        let stages_cb = Arc::clone(&stages);
        let staged = updater
            .download_and_stage(&check, move |p| {
                stages_cb.lock().expect("lock").push(p.stage);
            })
            .await
            .expect("stage");

        assert_eq!(staged.verified_sha256, sha);
        assert!(staged.payload_root.join("Contents/MacOS/lunampv").is_file());
        let recorded = stages.lock().expect("lock");
        assert!(recorded.contains(&UpdateStage::Verifying));
        assert!(recorded.contains(&UpdateStage::Extracting));
        assert!(recorded.contains(&UpdateStage::ReadyToRestart));

        server.abort();
    }

    #[tokio::test]
    async fn rejects_sha256_mismatch_and_bad_pe_magic() {
        let tmp = TempDir::new().expect("tempdir");

        // Case 1: Tampered SHA256SUMS.txt must fail before extraction.
        let pe = synthetic_pe(0x8664, 2048);
        let zip_bytes = build_zip_bytes(&[("lunampv.exe", &pe)]);
        let bad_sums = format!("{}  LunaMPV-v0.2.0-windows-x64-portable.zip\n", "f".repeat(64));

        let mut routes: HashMap<String, (u16, String, Vec<u8>)> = HashMap::new();
        routes.insert(
            "/asset.zip".into(),
            (200, "application/zip".into(), zip_bytes),
        );
        routes.insert(
            "/SHA256SUMS.txt".into(),
            (200, "text/plain".into(), bad_sums.into_bytes()),
        );
        let (port, handle) = start_mock_server(routes).await;

        let mut cfg = UpdaterConfig::for_app("0.1.0", tmp.path().to_path_buf());
        cfg.proxy_fallback_enabled = false;
        cfg.target = UpdateTarget::WindowsX64Portable;
        cfg.min_binary_bytes = 512;

        let updater = Updater::new(cfg.clone());
        let fake_check = UpdateCheckResult {
            current_version: "0.1.0".into(),
            latest_version: Some("0.2.0".into()),
            latest_tag: Some("v0.2.0".into()),
            update_available: true,
            no_release_yet: false,
            release_url: None,
            release_notes_raw: String::new(),
            release_notes: FormattedReleaseNotes::default(),
            asset_name: Some("LunaMPV-v0.2.0-windows-x64-portable.zip".into()),
            asset_download_url: Some(format!("http://127.0.0.1:{port}/asset.zip")),
            asset_size: None,
            checksums_url: Some(format!("http://127.0.0.1:{port}/SHA256SUMS.txt")),
            in_app_update_supported: true,
            unsupported_reason: None,
            checked_at: Utc::now().to_rfc3339(),
        };

        let err = updater
            .download_and_stage(&fake_check, |_| {})
            .await
            .expect_err("must reject sha mismatch");
        assert!(matches!(err, UpdaterError::ChecksumMismatch(_)));
        handle.abort();

        // Case 2: Valid SHA256 but corrupted PE header must fail binary validation.
        let bad_zip = build_zip_bytes(&[("lunampv.exe", &vec![0x41u8; 2048])]);
        let good_sha = hex::encode(Sha256::digest(&bad_zip));
        let good_sums = format!("{good_sha}  LunaMPV-v0.2.0-windows-x64-portable.zip\n");
        let mut routes2 = HashMap::new();
        routes2.insert("/asset.zip".into(), (200, "application/zip".into(), bad_zip));
        routes2.insert(
            "/SHA256SUMS.txt".into(),
            (200, "text/plain".into(), good_sums.into_bytes()),
        );
        let (port2, handle2) = start_mock_server(routes2).await;

        let mut check2 = fake_check;
        check2.asset_download_url = Some(format!("http://127.0.0.1:{port2}/asset.zip"));
        check2.checksums_url = Some(format!("http://127.0.0.1:{port2}/SHA256SUMS.txt"));

        let err2 = updater
            .download_and_stage(&check2, |_| {})
            .await
            .expect_err("must reject invalid PE");
        assert!(matches!(err2, UpdaterError::InvalidBinary(_)));
        handle2.abort();
    }

    #[tokio::test]
    async fn proxy_fallback_recovers_when_primary_endpoint_fails() {
        let tmp = TempDir::new().expect("tempdir");
        let release_json = serde_json::json!({
            "tag_name": "v0.3.0",
            "html_url": "https://github.com/Nexusyyan/lunampv/releases/tag/v0.3.0",
            "body": "### Improvements\n- Proxy fallback verified",
            "assets": []
        });

        let dead_url = "http://127.0.0.1:1/releases/latest";
        let mut routes: HashMap<String, (u16, String, Vec<u8>)> = HashMap::new();
        routes.insert(
            format!("/proxy/{dead_url}"),
            (
                200,
                "application/json".into(),
                serde_json::to_vec(&release_json).expect("json"),
            ),
        );
        let (port, handle) = start_mock_server(routes).await;

        let mut cfg = UpdaterConfig::for_app("0.1.0", tmp.path().to_path_buf());
        cfg.api_url = dead_url.into();
        cfg.proxy_fallback_enabled = true;
        cfg.proxy_prefixes = vec![format!("http://127.0.0.1:{port}/proxy/")];

        let updater = Updater::new(cfg);
        let res = updater.check().await.expect("fallback check succeeds");
        assert!(res.update_available);
        assert_eq!(res.latest_version.as_deref(), Some("0.3.0"));
        handle.abort();
    }

    #[test]
    fn default_config_disables_mirror_prefix_fallback() {
        let tmp = TempDir::new().expect("tempdir");
        assert!(DEFAULT_PROXY_PREFIXES.is_empty());
        let cfg = UpdaterConfig::for_app("0.1.0", tmp.path().to_path_buf());
        assert!(!cfg.proxy_fallback_enabled);
        assert!(cfg.proxy_prefixes.is_empty());
        let updater = Updater::new(cfg);
        assert_eq!(
            updater.candidate_urls("https://api.github.com/repos/Nexusyyan/lunampv/releases/latest"),
            vec!["https://api.github.com/repos/Nexusyyan/lunampv/releases/latest".to_string()]
        );
    }

    #[tokio::test]
    async fn enforces_reentrancy_lock_against_concurrent_downloads() {
        let tmp = TempDir::new().expect("tempdir");
        let cfg = UpdaterConfig::for_app("0.1.0", tmp.path().to_path_buf());
        let updater = Updater::new(cfg);

        // Hold the lock directly and verify download_and_stage fails with AlreadyInProgress.
        let _held = ReentrancyGuard::acquire(&updater.in_progress).expect("acquire");
        let dummy_check = UpdateCheckResult {
            current_version: "0.1.0".into(),
            latest_version: Some("0.2.0".into()),
            latest_tag: Some("v0.2.0".into()),
            update_available: true,
            no_release_yet: false,
            release_url: None,
            release_notes_raw: String::new(),
            release_notes: FormattedReleaseNotes::default(),
            asset_name: Some("LunaMPV-v0.2.0-macos-arm64.zip".into()),
            asset_download_url: Some("http://127.0.0.1:1/a.zip".into()),
            asset_size: None,
            checksums_url: Some("http://127.0.0.1:1/SHA256SUMS.txt".into()),
            in_app_update_supported: true,
            unsupported_reason: None,
            checked_at: Utc::now().to_rfc3339(),
        };

        let err = updater
            .download_and_stage(&dummy_check, |_| {})
            .await
            .expect_err("must reject concurrent download");
        assert!(matches!(err, UpdaterError::AlreadyInProgress));
    }

    #[tokio::test]
    async fn cancel_handle_aborts_active_download_cleanly() {
        let tmp = TempDir::new().expect("tempdir");
        let pe = synthetic_pe(0x8664, 2048);
        let zip_bytes = build_zip_bytes(&[("lunampv.exe", &pe)]);
        let sha = hex::encode(Sha256::digest(&zip_bytes));
        let asset_name = "LunaMPV-v0.2.0-windows-x64-portable.zip";
        let sums = format!("{sha}  {asset_name}\n");

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let sums_bytes = sums.into_bytes();

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let sums_bytes = sums_bytes.clone();
                let zip_bytes = zip_bytes.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|l| l.split_whitespace().nth(1))
                        .unwrap_or("/");
                    if path == "/SHA256SUMS.txt" {
                        let hdr = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            sums_bytes.len()
                        );
                        let _ = stream.write_all(hdr.as_bytes()).await;
                        let _ = stream.write_all(&sums_bytes).await;
                    } else {
                        let hdr = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            zip_bytes.len()
                        );
                        let _ = stream.write_all(hdr.as_bytes()).await;
                        // Stream slowly one tiny chunk at a time so cancellation lands deterministically.
                        for chunk in zip_bytes.chunks(16) {
                            if stream.write_all(chunk).await.is_err() {
                                break;
                            }
                            let _ = stream.flush().await;
                            tokio::time::sleep(Duration::from_millis(40)).await;
                        }
                    }
                });
            }
        });

        let mut cfg = UpdaterConfig::for_app("0.1.0", tmp.path().to_path_buf());
        cfg.target = UpdateTarget::WindowsX64Portable;
        cfg.min_binary_bytes = 512;
        let updater = Arc::new(Updater::new(cfg));

        let check = UpdateCheckResult {
            current_version: "0.1.0".into(),
            latest_version: Some("0.2.0".into()),
            latest_tag: Some("v0.2.0".into()),
            update_available: true,
            no_release_yet: false,
            release_url: None,
            release_notes_raw: String::new(),
            release_notes: FormattedReleaseNotes::default(),
            asset_name: Some(asset_name.into()),
            asset_download_url: Some(format!("http://127.0.0.1:{port}/asset.zip")),
            asset_size: None,
            checksums_url: Some(format!("http://127.0.0.1:{port}/SHA256SUMS.txt")),
            in_app_update_supported: true,
            unsupported_reason: None,
            checked_at: Utc::now().to_rfc3339(),
        };

        let canceller = Arc::clone(&updater);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(60)).await;
            canceller.cancel();
        });

        let err = updater
            .download_and_stage(&check, |_| {})
            .await
            .expect_err("cancelled download must fail with Cancelled");
        assert!(matches!(err, UpdaterError::Cancelled), "got: {err:?}");
        assert!(!updater.is_in_progress());
        server.abort();
    }
}
