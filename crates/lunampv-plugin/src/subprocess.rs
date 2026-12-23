use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;

use crate::error::{PluginError, PluginResult};

/// Strict allowlist of executables plugins may invoke.
pub const ALLOWED_PROGRAMS: &[&str] = &["yt-dlp", "ffmpeg", "ffprobe", "vspipe"];
pub const DEFAULT_TIMEOUT_MS: u64 = 30_000;
pub const MAX_TIMEOUT_MS: u64 = 120_000;
pub const MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;

/// Standard extra binary directories that GUI-launched desktop apps often lack in `PATH`
/// (e.g. macOS launchd omits `/opt/homebrew/bin` and `~/.local/bin`).
fn extra_binary_dirs() -> Vec<PathBuf> {
    let mut dirs_out = Vec::new();
    #[cfg(unix)]
    {
        for static_dir in [
            "/opt/homebrew/bin",
            "/opt/homebrew/sbin",
            "/usr/local/bin",
            "/opt/local/bin",
            "/usr/bin",
            "/bin",
        ] {
            dirs_out.push(PathBuf::from(static_dir));
        }
        if let Some(home) = dirs::home_dir() {
            dirs_out.push(home.join(".local/bin"));
            dirs_out.push(home.join(".cargo/bin"));
        }
    }
    #[cfg(windows)]
    {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            dirs_out.push(PathBuf::from(&local_app_data).join("Microsoft\\WinGet\\Links"));
        }
        if let Some(home) = dirs::home_dir() {
            dirs_out.push(home.join("scoop\\shims"));
            dirs_out.push(home.join(".cargo\\bin"));
        }
        dirs_out.push(PathBuf::from("C:\\ProgramData\\chocolatey\\bin"));
    }
    dirs_out
}

/// Builds a deduplicated `PATH` value combining existing process `PATH` with standard user/package
/// manager bin directories so allowlisted tools (and helper binaries like `ffmpeg`/`node` invoked
/// by `yt-dlp`) are discovered reliably even when launched from Finder/Spotlight.
pub fn build_augmented_path() -> OsString {
    let mut combined: Vec<PathBuf> = Vec::new();
    if let Some(existing) = std::env::var_os("PATH") {
        for p in std::env::split_paths(&existing) {
            if !p.as_os_str().is_empty() && !combined.contains(&p) {
                combined.push(p);
            }
        }
    }
    for extra in extra_binary_dirs() {
        if !combined.contains(&extra) {
            combined.push(extra);
        }
    }
    std::env::join_paths(combined).unwrap_or_else(|_| std::env::var_os("PATH").unwrap_or_default())
}

/// Resolves an already-validated allowlisted program name against `PATH` and standard tool dirs.
pub fn resolve_allowed_program(program: &str) -> PathBuf {
    let augmented = build_augmented_path();
    for dir in std::env::split_paths(&augmented) {
        #[cfg(windows)]
        {
            for ext in ["exe", "cmd", "bat"] {
                let cand = dir.join(format!("{program}.{ext}"));
                if cand.is_file() {
                    return cand;
                }
            }
        }
        let cand = dir.join(program);
        if cand.is_file() {
            return cand;
        }
    }
    Path::new(program).to_path_buf()
}

/// Output captured from an allowlisted subprocess invocation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubprocessOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub truncated: bool,
}

/// Validates that `program` is strictly one of the allowlisted binary names with zero
/// path separators or shell metacharacters.
pub fn validate_program_name(program: &str, allowlist: &[&str]) -> PluginResult<()> {
    if program.is_empty() {
        return Err(PluginError::Subprocess("program name cannot be empty".into()));
    }
    if program.contains('/')
        || program.contains('\\')
        || program.contains("..")
        || program.chars().any(|c| {
            matches!(
                c,
                ';' | '&' | '|' | '$' | '`' | '>' | '<' | '(' | ')' | '\n' | '\r' | '\0' | ' '
            )
        })
    {
        return Err(PluginError::Subprocess(format!(
            "program '{program}' contains disallowed path or shell characters"
        )));
    }
    if !allowlist.contains(&program) {
        return Err(PluginError::Subprocess(format!(
            "program '{program}' is not in the subprocess allowlist"
        )));
    }
    Ok(())
}

/// Allowlisted subprocess runner enforcing timeouts and output size limits.
#[derive(Debug, Clone)]
pub struct SubprocessRunner {
    allowlist: Vec<String>,
    max_output_bytes: usize,
}

impl Default for SubprocessRunner {
    fn default() -> Self {
        Self::new()
    }
}

impl SubprocessRunner {
    pub fn new() -> Self {
        Self {
            allowlist: ALLOWED_PROGRAMS.iter().map(|s| (*s).to_string()).collect(),
            max_output_bytes: MAX_OUTPUT_BYTES,
        }
    }

    #[cfg(all(test, unix))]
    pub(crate) fn with_test_config(allowlist: Vec<String>, max_output_bytes: usize) -> Self {
        Self {
            allowlist,
            max_output_bytes,
        }
    }

    /// Runs an allowlisted executable directly (never via a shell) with bounded timeout and output.
    pub async fn run(
        &self,
        program: &str,
        args: &[String],
        timeout_ms: Option<u64>,
    ) -> PluginResult<SubprocessOutput> {
        let allow_refs: Vec<&str> = self.allowlist.iter().map(String::as_str).collect();
        validate_program_name(program, &allow_refs)?;

        for arg in args {
            if arg.contains('\0') {
                return Err(PluginError::Subprocess(
                    "subprocess argument contains NUL byte".into(),
                ));
            }
        }

        let effective_timeout_ms = timeout_ms
            .unwrap_or(DEFAULT_TIMEOUT_MS)
            .clamp(500, MAX_TIMEOUT_MS);

        let resolved_program = resolve_allowed_program(program);
        let augmented_path = build_augmented_path();
        let mut cmd = Command::new(&resolved_program);
        cmd.args(args)
            .env("PATH", &augmented_path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        #[cfg(target_os = "windows")]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(|e| {
            PluginError::Subprocess(format!("failed to spawn '{program}': {e}"))
        })?;

        let stdout_pipe = child
            .stdout
            .take()
            .ok_or_else(|| PluginError::Subprocess("missing child stdout pipe".into()))?;
        let stderr_pipe = child
            .stderr
            .take()
            .ok_or_else(|| PluginError::Subprocess("missing child stderr pipe".into()))?;

        let max_bytes = self.max_output_bytes;
        let stdout_task = tokio::spawn(read_bounded(stdout_pipe, max_bytes));
        let stderr_task = tokio::spawn(read_bounded(stderr_pipe, max_bytes));

        let wait_res = tokio::time::timeout(
            Duration::from_millis(effective_timeout_ms),
            child.wait(),
        )
        .await;

        let status = match wait_res {
            Ok(Ok(status)) => status,
            Ok(Err(e)) => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                stdout_task.abort();
                stderr_task.abort();
                return Err(PluginError::Subprocess(format!(
                    "failed waiting for '{program}': {e}"
                )));
            }
            Err(_) => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                stdout_task.abort();
                stderr_task.abort();
                return Err(PluginError::Subprocess(format!(
                    "process '{program}' timed out after {effective_timeout_ms}ms"
                )));
            }
        };

        let (stdout_bytes, stdout_trunc) = stdout_task
            .await
            .map_err(|e| PluginError::Subprocess(format!("stdout task join error: {e}")))??;
        let (stderr_bytes, stderr_trunc) = stderr_task
            .await
            .map_err(|e| PluginError::Subprocess(format!("stderr task join error: {e}")))??;

        Ok(SubprocessOutput {
            exit_code: status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&stdout_bytes).into_owned(),
            stderr: String::from_utf8_lossy(&stderr_bytes).into_owned(),
            truncated: stdout_trunc || stderr_trunc,
        })
    }
}

async fn read_bounded<R: AsyncRead + Unpin>(
    mut reader: R,
    max_bytes: usize,
) -> PluginResult<(Vec<u8>, bool)> {
    let mut out = Vec::new();
    let mut buf = [0u8; 8192];
    let mut truncated = false;

    loop {
        let n = reader.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        if out.len() < max_bytes {
            let remaining = max_bytes - out.len();
            let take = n.min(remaining);
            out.extend_from_slice(&buf[..take]);
            if take < n {
                truncated = true;
            }
        } else {
            // Keep draining pipe so child cannot block on a full OS pipe buffer.
            truncated = true;
        }
    }

    Ok((out, truncated))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_strict_allowlist() {
        for ok in ALLOWED_PROGRAMS {
            assert!(validate_program_name(ok, ALLOWED_PROGRAMS).is_ok());
        }
        for bad in [
            "",
            "sh",
            "bash",
            "cmd",
            "powershell",
            "/usr/bin/ffmpeg",
            "../ffmpeg",
            "ffmpeg;id",
            "yt-dlp && whoami",
            "python3",
        ] {
            assert!(validate_program_name(bad, ALLOWED_PROGRAMS).is_err(), "{bad}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn captures_output_enforces_cap_and_kills_on_timeout() {
        let runner = SubprocessRunner::with_test_config(
            vec!["echo".into(), "sleep".into(), "yes".into()],
            16,
        );

        let out = runner
            .run("echo", &["hello-lunampv".into()], Some(5_000))
            .await
            .expect("echo");
        assert_eq!(out.exit_code, 0);
        assert_eq!(out.stdout.trim(), "hello-lunampv");
        assert!(!out.truncated);

        // Exceeds 16-byte cap cleanly without blocking.
        let long_arg = "x".repeat(64);
        let trunc = runner
            .run("echo", &[long_arg], Some(5_000))
            .await
            .expect("truncated echo");
        assert!(trunc.truncated);
        assert_eq!(trunc.stdout.len(), 16);

        // Timeout kills long-running child cleanly.
        let err = runner
            .run("sleep", &["5".into()], Some(500))
            .await
            .expect_err("must time out");
        assert!(err.to_string().contains("timed out"));
    }

    #[test]
    fn augmented_path_includes_standard_tool_dirs_and_resolves_system_binary() {
        let path_val = build_augmented_path();
        let dirs: Vec<PathBuf> = std::env::split_paths(&path_val).collect();
        #[cfg(unix)]
        {
            assert!(dirs.contains(&PathBuf::from("/opt/homebrew/bin")));
            assert!(dirs.contains(&PathBuf::from("/usr/local/bin")));
            let resolved = resolve_allowed_program("sh");
            assert!(resolved.is_absolute() && resolved.is_file());
        }
        #[cfg(windows)]
        {
            assert!(!dirs.is_empty());
        }
    }
}
