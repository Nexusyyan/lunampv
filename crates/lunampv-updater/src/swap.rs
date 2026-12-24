use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::{UpdaterError, UpdaterResult};
use crate::platform::UpdateTarget;
use crate::verify::is_protected_user_data_path;

pub const APPLY_RESULT_FILE_NAME: &str = "update-apply-result.json";
const WINDOWS_RENAME_RETRIES: usize = 25;
const WINDOWS_RENAME_RETRY_MS: u64 = 200;

/// Post-update status persisted by the atomic swapper and consumed on next app launch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateApplyResult {
    pub success: bool,
    pub from_version: String,
    pub to_version: String,
    pub to_tag: String,
    pub error: Option<String>,
    pub applied_at: String,
}

/// Complete swap specification shared between the detached helper binary and swap routines.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdatePlan {
    pub parent_pid: u32,
    pub target: UpdateTarget,
    pub target_root: PathBuf,
    pub staged_root: PathBuf,
    pub executable_path: PathBuf,
    pub result_file: PathBuf,
    pub from_version: String,
    pub to_version: String,
    pub to_tag: String,
    pub relaunch: bool,
    #[serde(default)]
    pub requires_elevation: bool,
    #[serde(default)]
    pub cleanup_dir: Option<PathBuf>,
}

/// Persists `UpdateApplyResult` atomically to `path`.
pub fn save_apply_result(path: &Path, result: &UpdateApplyResult) -> UpdaterResult<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("tmp-{}", Uuid::new_v4().simple()));
    let bytes = serde_json::to_vec_pretty(result)?;
    std::fs::write(&tmp, bytes)?;
    if let Err(err) = std::fs::rename(&tmp, path) {
        #[cfg(target_os = "windows")]
        {
            if path.exists() {
                let _ = std::fs::remove_file(path);
                if std::fs::rename(&tmp, path).is_ok() {
                    return Ok(());
                }
            }
        }
        let _ = std::fs::remove_file(&tmp);
        return Err(UpdaterError::Io(err));
    }
    Ok(())
}

/// Reads and deletes `<data_dir>/update-apply-result.json` on app startup so a post-update
/// toast is shown once.
pub fn consume_apply_result(data_dir: &Path) -> UpdaterResult<Option<UpdateApplyResult>> {
    let path = data_dir.join(APPLY_RESULT_FILE_NAME);
    if !path.is_file() {
        return Ok(None);
    }
    let raw = std::fs::read_to_string(&path)?;
    let _ = std::fs::remove_file(&path);
    let parsed: UpdateApplyResult = serde_json::from_str(&raw)?;
    Ok(Some(parsed))
}

/// Performs an atomic swap with `.bak` backup and full rollback on any failure.
/// Preserves all protected user-data files on portable Windows installs.
pub fn apply_staged_swap(plan: &UpdatePlan) -> UpdaterResult<UpdateApplyResult> {
    let swap_outcome = match plan.target {
        UpdateTarget::MacosArm64 | UpdateTarget::MacosX86_64 => apply_macos_bundle_swap(plan),
        UpdateTarget::WindowsX64Portable => apply_windows_portable_swap(plan),
    };

    match swap_outcome {
        Ok(()) => {
            let result = UpdateApplyResult {
                success: true,
                from_version: plan.from_version.clone(),
                to_version: plan.to_version.clone(),
                to_tag: plan.to_tag.clone(),
                error: None,
                applied_at: Utc::now().to_rfc3339(),
            };
            let _ = save_apply_result(&plan.result_file, &result);
            Ok(result)
        }
        Err(err) => {
            let result = UpdateApplyResult {
                success: false,
                from_version: plan.from_version.clone(),
                to_version: plan.to_version.clone(),
                to_tag: plan.to_tag.clone(),
                error: Some(err.to_string()),
                applied_at: Utc::now().to_rfc3339(),
            };
            let _ = save_apply_result(&plan.result_file, &result);
            Err(err)
        }
    }
}

fn apply_macos_bundle_swap(plan: &UpdatePlan) -> UpdaterResult<()> {
    if !plan.staged_root.exists() {
        return Err(UpdaterError::SwapFailed {
            message: format!(
                "staged app bundle missing: {}",
                plan.staged_root.display()
            ),
            rolled_back: true,
        });
    }

    let backup_path = backup_sibling_path(&plan.target_root);
    if backup_path.exists() {
        let _ = remove_path_any(&backup_path);
    }

    let had_existing = plan.target_root.exists();
    if had_existing {
        rename_with_retry(&plan.target_root, &backup_path).map_err(|e| {
            UpdaterError::SwapFailed {
                message: format!("failed to back up current bundle: {e}"),
                rolled_back: true,
            }
        })?;
    }

    if let Err(err) = move_path_atomic_or_copy(&plan.staged_root, &plan.target_root) {
        let _ = remove_path_any(&plan.target_root);
        let rolled_back = if had_existing {
            rename_with_retry(&backup_path, &plan.target_root).is_ok()
        } else {
            true
        };
        return Err(UpdaterError::SwapFailed {
            message: format!("failed moving staged bundle into place: {err}"),
            rolled_back,
        });
    }

    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("xattr")
            .args(["-dr", "com.apple.quarantine"])
            .arg(&plan.target_root)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }

    if had_existing {
        let _ = remove_path_any(&backup_path);
    }
    Ok(())
}

fn apply_windows_portable_swap(plan: &UpdatePlan) -> UpdaterResult<()> {
    apply_windows_portable_swap_inner(plan, None)
}

fn apply_windows_portable_swap_inner(
    plan: &UpdatePlan,
    fail_on_entry: Option<&str>,
) -> UpdaterResult<()> {
    if !plan.staged_root.is_dir() {
        return Err(UpdaterError::SwapFailed {
            message: format!(
                "staged portable directory missing: {}",
                plan.staged_root.display()
            ),
            rolled_back: true,
        });
    }
    std::fs::create_dir_all(&plan.target_root)?;

    let mut staged_items = Vec::new();
    for entry in std::fs::read_dir(&plan.staged_root)? {
        let entry = entry?;
        let name = entry.file_name();
        let rel = PathBuf::from(&name);
        if is_protected_user_data_path(&rel) {
            continue;
        }
        staged_items.push((name, entry.path()));
    }
    staged_items.sort_by(|a, b| a.0.cmp(&b.0));

    // Track `(target_path, optional_backup_path)` for deterministic reverse rollback.
    let mut swapped: Vec<(PathBuf, Option<PathBuf>)> = Vec::new();
    let backup_suffix = format!("bak-{}", Uuid::new_v4().simple());

    for (name, staged_item) in staged_items {
        let target_item = plan.target_root.join(&name);
        let mut backup_opt: Option<PathBuf> = None;

        if target_item.exists() {
            let bak = plan
                .target_root
                .join(format!("{}.{backup_suffix}", name.to_string_lossy()));
            if let Err(err) = rename_with_retry(&target_item, &bak) {
                let rolled_back = rollback_swapped(&swapped);
                return Err(UpdaterError::SwapFailed {
                    message: format!(
                        "failed backing up '{}': {err}",
                        target_item.display()
                    ),
                    rolled_back,
                });
            }
            backup_opt = Some(bak);
        }

        let swap_res = if fail_on_entry.is_some_and(|f| name.to_string_lossy() == f) {
            Err(std::io::Error::other("injected mid-swap failure"))
        } else {
            move_path_atomic_or_copy(&staged_item, &target_item)
        };

        if let Err(err) = swap_res {
            let _ = remove_path_any(&target_item);
            let mut rolled_back = true;
            if let Some(bak) = backup_opt {
                rolled_back &= rename_with_retry(&bak, &target_item).is_ok();
            }
            rolled_back &= rollback_swapped(&swapped);
            return Err(UpdaterError::SwapFailed {
                message: format!(
                    "failed swapping '{}' into place: {err}",
                    target_item.display()
                ),
                rolled_back,
            });
        }

        swapped.push((target_item, backup_opt));
    }

    // All swaps succeeded: clean up backups and staging directory.
    for (_, bak_opt) in swapped {
        if let Some(bak) = bak_opt {
            let _ = remove_path_any(&bak);
        }
    }
    let _ = remove_path_any(&plan.staged_root);

    Ok(())
}

fn rollback_swapped(swapped: &[(PathBuf, Option<PathBuf>)]) -> bool {
    let mut all_ok = true;
    for (target, bak_opt) in swapped.iter().rev() {
        let _ = remove_path_any(target);
        if let Some(bak) = bak_opt
            && rename_with_retry(bak, target).is_err()
        {
            all_ok = false;
        }
    }
    all_ok
}

fn backup_sibling_path(target: &Path) -> PathBuf {
    let name = target
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "LunaMPV.app".to_string());
    target.with_file_name(format!("{name}.bak"))
}

fn rename_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let max_attempts = if cfg!(target_os = "windows") {
        WINDOWS_RENAME_RETRIES
    } else {
        3
    };
    let mut last_err = None;
    for attempt in 0..max_attempts {
        match std::fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(err) => {
                last_err = Some(err);
                if attempt + 1 < max_attempts {
                    std::thread::sleep(Duration::from_millis(WINDOWS_RENAME_RETRY_MS));
                }
            }
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::other("rename failed")))
}

fn move_path_atomic_or_copy(src: &Path, dst: &Path) -> std::io::Result<()> {
    if rename_with_retry(src, dst).is_ok() {
        return Ok(());
    }
    // Cross-volume fallback: copy then remove source.
    copy_recursive(src, dst)?;
    remove_path_any(src)?;
    Ok(())
}

fn copy_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    let meta = std::fs::symlink_metadata(src)?;
    if meta.is_dir() {
        std::fs::create_dir_all(dst)?;
        for entry in std::fs::read_dir(src)? {
            let entry = entry?;
            copy_recursive(&entry.path(), &dst.join(entry.file_name()))?;
        }
    } else {
        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::copy(src, dst)?;
    }
    Ok(())
}

fn remove_path_any(path: &Path) -> std::io::Result<()> {
    if !path.exists() {
        return Ok(());
    }
    if path.is_dir() {
        std::fs::remove_dir_all(path)
    } else {
        std::fs::remove_file(path)
    }
}

/// Generates a pure-ASCII macOS detached `/bin/sh` atomic swap + rollback + relaunch script.
pub fn generate_macos_swap_script(plan: &UpdatePlan) -> String {
    let target = shell_quote(&plan.target_root.to_string_lossy());
    let backup = shell_quote(&backup_sibling_path(&plan.target_root).to_string_lossy());
    let staged = shell_quote(&plan.staged_root.to_string_lossy());
    let result_file = shell_quote(&plan.result_file.to_string_lossy());
    let from_ver = json_escape(&plan.from_version);
    let to_ver = json_escape(&plan.to_version);
    let to_tag = json_escape(&plan.to_tag);
    let relaunch_line = if plan.relaunch {
        "open -n \"$TARGET\" >/dev/null 2>&1 || true"
    } else {
        ":"
    };

    format!(
        r#"#!/bin/sh
set -u

PARENT_PID={pid}
TARGET={target}
BACKUP={backup}
STAGED={staged}
RESULT_FILE={result_file}

write_result() {{
  SUCCESS="$1"
  ERR_JSON="$2"
  NOW="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  mkdir -p "$(dirname "$RESULT_FILE")"
  cat > "$RESULT_FILE.tmp" <<EOF
{{
  "success": $SUCCESS,
  "from_version": "{from_ver}",
  "to_version": "{to_ver}",
  "to_tag": "{to_tag}",
  "error": $ERR_JSON,
  "applied_at": "$NOW"
}}
EOF
  mv -f "$RESULT_FILE.tmp" "$RESULT_FILE"
}}

# Wait up to 30 seconds for parent process to exit.
COUNT=0
while kill -0 "$PARENT_PID" 2>/dev/null; do
  COUNT=$((COUNT + 1))
  if [ "$COUNT" -ge 150 ]; then
    write_result false "\"timed out waiting for parent process to exit\""
    exit 1
  fi
  sleep 0.2
done

if [ ! -d "$STAGED" ]; then
  write_result false "\"staged application bundle is missing\""
  exit 1
fi

rm -rf "$BACKUP"

HAD_EXISTING=0
if [ -e "$TARGET" ]; then
  HAD_EXISTING=1
  if ! mv "$TARGET" "$BACKUP"; then
    write_result false "\"failed to back up existing application bundle\""
    exit 1
  fi
fi

if ! mv "$STAGED" "$TARGET"; then
  rm -rf "$TARGET"
  if [ "$HAD_EXISTING" -eq 1 ]; then
    mv "$BACKUP" "$TARGET" || true
  fi
  write_result false "\"failed to swap staged application bundle; rolled back\""
  exit 1
fi

xattr -dr com.apple.quarantine "$TARGET" 2>/dev/null || true
rm -rf "$BACKUP"
write_result true null
{relaunch_line}
rm -f "$0"
"#,
        pid = plan.parent_pid,
    )
}

/// Generates a pure-ASCII Windows detached PowerShell atomic swap + rollback + relaunch script.
pub fn generate_windows_swap_script(plan: &UpdatePlan) -> String {
    let target = ps_quote(&plan.target_root.to_string_lossy());
    let staged = ps_quote(&plan.staged_root.to_string_lossy());
    let exe = ps_quote(&plan.executable_path.to_string_lossy());
    let result_file = ps_quote(&plan.result_file.to_string_lossy());
    let from_ver = ps_quote(&plan.from_version);
    let to_ver = ps_quote(&plan.to_version);
    let to_tag = ps_quote(&plan.to_tag);
    let relaunch_block = if plan.relaunch {
        "Start-Process -FilePath $ExePath | Out-Null"
    } else {
        ""
    };

    format!(
        r#"$ErrorActionPreference = 'Stop'

$ParentPid = {pid}
$TargetRoot = {target}
$StagedRoot = {staged}
$ExePath = {exe}
$ResultFile = {result_file}
$FromVersion = {from_ver}
$ToVersion = {to_ver}
$ToTag = {to_tag}
$Protected = @(
  'portable.json',
  'settings.json',
  'history.json',
  'playlist.json',
  'plugins-state.json',
  'plugin-storage',
  'lunampv-data',
  'logs',
  'update-apply-result.json'
)

function Write-ApplyResult([bool]$Success, [string]$ErrMsg) {{
  $parent = Split-Path -Parent $ResultFile
  if ($parent -and -not (Test-Path $parent)) {{
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
  }}
  $payload = [ordered]@{{
    success = $Success
    from_version = $FromVersion
    to_version = $ToVersion
    to_tag = $ToTag
    error = $(if ($Success) {{ $null }} else {{ $ErrMsg }})
    applied_at = (Get-Date).ToUniversalTime().ToString('o')
  }} | ConvertTo-Json -Depth 4
  Set-Content -Path $ResultFile -Value $payload -Encoding UTF8
}}

function Move-WithRetry([string]$Src, [string]$Dst) {{
  for ($i = 0; $i -lt 25; $i++) {{
    try {{
      Move-Item -Path $Src -Destination $Dst -Force
      return
    }} catch {{
      if ($i -eq 24) {{ throw }}
      Start-Sleep -Milliseconds 200
    }}
  }}
}}

# Wait up to 30 seconds for parent PID to exit.
for ($w = 0; $w -lt 150; $w++) {{
  if (-not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) {{
    break
  }}
  Start-Sleep -Milliseconds 200
}}

$Swapped = New-Object System.Collections.Generic.List[object]
$BakSuffix = "bak-" + ([Guid]::NewGuid().ToString('N'))

try {{
  if (-not (Test-Path $StagedRoot)) {{
    throw "Staged directory not found: $StagedRoot"
  }}
  if (-not (Test-Path $TargetRoot)) {{
    New-Item -ItemType Directory -Path $TargetRoot -Force | Out-Null
  }}

  $items = Get-ChildItem -Path $StagedRoot -Force
  foreach ($item in $items) {{
    $lower = $item.Name.ToLowerInvariant()
    if ($Protected -contains $lower -or $lower.EndsWith('-data')) {{
      continue
    }}
    $targetItem = Join-Path $TargetRoot $item.Name
    $backupItem = $null
    if (Test-Path $targetItem) {{
      $backupItem = Join-Path $TargetRoot ($item.Name + '.' + $BakSuffix)
      Move-WithRetry $targetItem $backupItem
    }}
    try {{
      Move-WithRetry $item.FullName $targetItem
      $Swapped.Add([pscustomobject]@{{ Target = $targetItem; Backup = $backupItem }})
    }} catch {{
      if (Test-Path $targetItem) {{
        Remove-Item -Path $targetItem -Recurse -Force -ErrorAction SilentlyContinue
      }}
      if ($backupItem -and (Test-Path $backupItem)) {{
        Move-WithRetry $backupItem $targetItem
      }}
      throw
    }}
  }}

  foreach ($entry in $Swapped) {{
    if ($entry.Backup -and (Test-Path $entry.Backup)) {{
      Remove-Item -Path $entry.Backup -Recurse -Force -ErrorAction SilentlyContinue
    }}
  }}
  Remove-Item -Path $StagedRoot -Recurse -Force -ErrorAction SilentlyContinue
  Write-ApplyResult $true ''
  {relaunch_block}
}} catch {{
  for ($idx = $Swapped.Count - 1; $idx -ge 0; $idx--) {{
    $entry = $Swapped[$idx]
    if (Test-Path $entry.Target) {{
      Remove-Item -Path $entry.Target -Recurse -Force -ErrorAction SilentlyContinue
    }}
    if ($entry.Backup -and (Test-Path $entry.Backup)) {{
      try {{ Move-WithRetry $entry.Backup $entry.Target }} catch {{}}
    }}
  }}
  Write-ApplyResult $false $_.Exception.Message
  exit 1
}} finally {{
  Remove-Item -Path $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue
}}
"#,
        pid = plan.parent_pid,
    )
}

/// Writes the platform-appropriate detached atomic swap script to `script_dir` and spawns it.
pub fn spawn_detached_swap(plan: &UpdatePlan, script_dir: &Path) -> UpdaterResult<PathBuf> {
    std::fs::create_dir_all(script_dir)?;
    let script_id = Uuid::new_v4().simple();

    match plan.target {
        UpdateTarget::MacosArm64 | UpdateTarget::MacosX86_64 => {
            let script_path = script_dir.join(format!("lunampv-apply-{script_id}.sh"));
            let content = generate_macos_swap_script(plan);
            std::fs::write(&script_path, content)?;

            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(
                    &script_path,
                    std::fs::Permissions::from_mode(0o700),
                );
            }

            Command::new("/bin/sh")
                .arg(&script_path)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| UpdaterError::SwapFailed {
                    message: format!("failed spawning detached macOS swap script: {e}"),
                    rolled_back: true,
                })?;

            Ok(script_path)
        }
        UpdateTarget::WindowsX64Portable => {
            let script_path = script_dir.join(format!("lunampv-apply-{script_id}.ps1"));
            let content = generate_windows_swap_script(plan);
            std::fs::write(&script_path, content)?;

            let mut cmd = Command::new("powershell.exe");
            cmd.args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-WindowStyle",
                "Hidden",
                "-File",
            ])
            .arg(&script_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                const DETACHED_PROCESS: u32 = 0x0000_0008;
                const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                cmd.creation_flags(DETACHED_PROCESS | CREATE_NO_WINDOW);
            }

            cmd.spawn().map_err(|e| UpdaterError::SwapFailed {
                message: format!("failed spawning detached Windows swap script: {e}"),
                rolled_back: true,
            })?;

            Ok(script_path)
        }
    }
}

/// Copies the current binary to a temporary helper executable in `staging_dir`, writes `plan`
/// as JSON, and spawns the detached helper with `--apply-update --plan <plan_path>`.
/// On Windows, prompts UAC (`-Verb RunAs`) only when `plan.requires_elevation` is true.
pub fn spawn_detached_helper(plan: &UpdatePlan, staging_dir: &Path) -> UpdaterResult<PathBuf> {
    std::fs::create_dir_all(staging_dir)?;
    let helper_id = Uuid::new_v4().simple();

    let helper_name = match plan.target {
        UpdateTarget::WindowsX64Portable => format!("lunampv-update-helper-{helper_id}.exe"),
        UpdateTarget::MacosArm64 | UpdateTarget::MacosX86_64 => {
            format!("lunampv-update-helper-{helper_id}")
        }
    };
    let helper_path = staging_dir.join(helper_name);
    let plan_path = staging_dir.join(format!("update-plan-{helper_id}.json"));

    std::fs::copy(&plan.executable_path, &helper_path).map_err(|e| UpdaterError::SwapFailed {
        message: format!(
            "failed staging update helper binary from '{}': {e}",
            plan.executable_path.display()
        ),
        rolled_back: true,
    })?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&helper_path, std::fs::Permissions::from_mode(0o700));
    }

    let plan_bytes = serde_json::to_vec_pretty(plan)?;
    std::fs::write(&plan_path, plan_bytes)?;

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        if plan.requires_elevation {
            let cmd_str = format!(
                "Start-Process -FilePath {} -ArgumentList '--apply-update','--plan',{} -Verb RunAs -WindowStyle Hidden",
                ps_quote(&helper_path.to_string_lossy()),
                ps_quote(&plan_path.to_string_lossy()),
            );
            Command::new("powershell.exe")
                .args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-WindowStyle",
                    "Hidden",
                    "-Command",
                    &cmd_str,
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(DETACHED_PROCESS | CREATE_NO_WINDOW)
                .spawn()
                .map_err(|e| UpdaterError::SwapFailed {
                    message: format!("failed spawning elevated Windows update helper: {e}"),
                    rolled_back: true,
                })?;
        } else {
            Command::new(&helper_path)
                .args(["--apply-update", "--plan"])
                .arg(&plan_path)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(DETACHED_PROCESS | CREATE_NO_WINDOW)
                .spawn()
                .map_err(|e| UpdaterError::SwapFailed {
                    message: format!("failed spawning detached Windows update helper: {e}"),
                    rolled_back: true,
                })?;
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        Command::new(&helper_path)
            .args(["--apply-update", "--plan"])
            .arg(&plan_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| UpdaterError::SwapFailed {
                message: format!("failed spawning detached update helper: {e}"),
                rolled_back: true,
            })?;
    }

    Ok(plan_path)
}

/// Executes an update plan from `plan_path`: waits for the parent process to exit, performs
/// atomic swap with automatic rollback, relaunches the updated binary if requested, and cleans
/// up plan/staging artifacts. Returns process exit code (`0` on success, `1` on failure).
pub fn run_helper_with_plan(plan_path: &Path) -> i32 {
    let raw = match std::fs::read_to_string(plan_path) {
        Ok(s) => s,
        Err(_) => return 1,
    };
    let plan: UpdatePlan = match serde_json::from_str(&raw) {
        Ok(p) => p,
        Err(_) => return 1,
    };

    wait_for_pid_exit(plan.parent_pid, Duration::from_secs(30));

    let code = match apply_staged_swap(&plan) {
        Ok(_) => {
            if plan.relaunch {
                relaunch_target(&plan);
            }
            0
        }
        Err(_) => 1,
    };

    let _ = std::fs::remove_file(plan_path);
    if let Some(ref cleanup_dir) = plan.cleanup_dir {
        let _ = remove_path_any(cleanup_dir);
    }
    code
}

/// Helper-mode entrypoint for `main()` when invoked with `--apply-update --plan <path>`.
/// Returns `Some(exit_code)` when helper mode ran, or `None` for normal app startup.
pub fn maybe_run_helper_from_args() -> Option<i32> {
    let args: Vec<String> = std::env::args().collect();
    if !args.iter().any(|a| a == "--apply-update") {
        return None;
    }
    let plan_idx = args.iter().position(|a| a == "--plan")?;
    let plan_path = PathBuf::from(args.get(plan_idx + 1)?);
    Some(run_helper_with_plan(&plan_path))
}

fn wait_for_pid_exit(pid: u32, timeout: Duration) {
    if pid == 0 {
        return;
    }
    let start = std::time::Instant::now();
    while start.elapsed() < timeout {
        if !is_pid_alive(pid) {
            break;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

/// Parses `tasklist /FI "PID eq <pid>" /FO CSV /NH` output to check whether `pid` is alive.
pub fn parse_tasklist_pid_alive(output: &str, pid: u32) -> bool {
    let pid_str = pid.to_string();
    for line in output.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with('"') {
            continue;
        }
        let mut cols = trimmed.split("\",\"");
        let _image = cols.next();
        if let Some(second_col) = cols.next() {
            let cleaned = second_col.trim_matches('"').trim();
            if cleaned == pid_str {
                return true;
            }
        }
    }
    false
}

#[cfg(unix)]
fn is_pid_alive(pid: u32) -> bool {
    Command::new("kill")
        .args(["-0", &pid.to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[cfg(target_os = "windows")]
fn is_pid_alive(pid: u32) -> bool {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let filter = format!("PID eq {pid}");
    let Ok(output) = Command::new("tasklist")
        .args(["/FI", &filter, "/FO", "CSV", "/NH"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
    else {
        return false;
    };
    if !output.status.success() {
        return false;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    parse_tasklist_pid_alive(&text, pid)
}

#[cfg(not(any(unix, target_os = "windows")))]
fn is_pid_alive(_pid: u32) -> bool {
    false
}

fn relaunch_target(plan: &UpdatePlan) {
    match plan.target {
        UpdateTarget::MacosArm64 | UpdateTarget::MacosX86_64 => {
            let _ = Command::new("open")
                .args(["-n"])
                .arg(&plan.target_root)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();
        }
        UpdateTarget::WindowsX64Portable => {
            if plan.requires_elevation {
                // Relaunch desktop GUI unelevated via explorer.exe when helper ran elevated.
                let _ = Command::new("explorer.exe")
                    .arg(&plan.executable_path)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn();
            } else {
                let _ = Command::new(&plan.executable_path)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn();
            }
        }
    }
}

fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn ps_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

fn json_escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn macos_atomic_swap_succeeds_and_writes_consumable_result() {
        let tmp = TempDir::new().expect("tempdir");
        let target_app = tmp.path().join("LunaMPV.app");
        let staged_app = tmp.path().join("staging/LunaMPV.app");
        let data_dir = tmp.path().join("data");

        std::fs::create_dir_all(target_app.join("Contents/MacOS")).expect("mkdir");
        std::fs::write(target_app.join("Contents/MacOS/lunampv"), b"v0.1.0").expect("write");

        std::fs::create_dir_all(staged_app.join("Contents/MacOS")).expect("mkdir");
        std::fs::write(staged_app.join("Contents/MacOS/lunampv"), b"v0.2.0").expect("write");

        let plan = UpdatePlan {
            parent_pid: 999_999,
            target: UpdateTarget::MacosArm64,
            target_root: target_app.clone(),
            staged_root: staged_app.clone(),
            executable_path: target_app.join("Contents/MacOS/lunampv"),
            result_file: data_dir.join(APPLY_RESULT_FILE_NAME),
            from_version: "0.1.0".into(),
            to_version: "0.2.0".into(),
            to_tag: "v0.2.0".into(),
            relaunch: false,
            requires_elevation: false,
            cleanup_dir: None,
        };

        let res = apply_staged_swap(&plan).expect("swap");
        assert!(res.success);
        assert_eq!(
            std::fs::read(target_app.join("Contents/MacOS/lunampv")).expect("read"),
            b"v0.2.0"
        );
        assert!(!backup_sibling_path(&target_app).exists());

        let consumed = consume_apply_result(&data_dir).expect("consume").expect("some");
        assert!(consumed.success);
        assert_eq!(consumed.to_version, "0.2.0");
        assert!(consume_apply_result(&data_dir).expect("second").is_none());
    }

    #[test]
    fn windows_portable_swap_preserves_user_data_and_rolls_back_on_failure() {
        let tmp = TempDir::new().expect("tempdir");
        let target_dir = tmp.path().join("install");
        let staged_dir = tmp.path().join("staged");
        let data_dir = tmp.path().join("data");

        std::fs::create_dir_all(target_dir.join("lunampv-data")).expect("mkdir");
        std::fs::write(target_dir.join("lunampv.exe"), b"old-exe").expect("write");
        std::fs::write(target_dir.join("libmpv-2.dll"), b"old-dll").expect("write");
        std::fs::write(target_dir.join("portable.json"), b"{\"user\":true}").expect("write");
        std::fs::write(target_dir.join("lunampv-data/settings.json"), b"{}").expect("write");

        std::fs::create_dir_all(&staged_dir).expect("mkdir");
        std::fs::write(staged_dir.join("lunampv.exe"), b"new-exe").expect("write");
        std::fs::write(staged_dir.join("libmpv-2.dll"), b"new-dll").expect("write");
        // Attempt to include protected user data in staged archive; swapper must skip it.
        std::fs::write(staged_dir.join("portable.json"), b"{\"overwritten\":true}").expect("write");

        let plan = UpdatePlan {
            parent_pid: 999_999,
            target: UpdateTarget::WindowsX64Portable,
            target_root: target_dir.clone(),
            staged_root: staged_dir,
            executable_path: target_dir.join("lunampv.exe"),
            result_file: data_dir.join(APPLY_RESULT_FILE_NAME),
            from_version: "0.1.0".into(),
            to_version: "0.2.0".into(),
            to_tag: "v0.2.0".into(),
            relaunch: false,
            requires_elevation: false,
            cleanup_dir: None,
        };

        let res = apply_staged_swap(&plan).expect("swap");
        assert!(res.success);
        assert_eq!(std::fs::read(target_dir.join("lunampv.exe")).expect("r"), b"new-exe");
        assert_eq!(std::fs::read(target_dir.join("libmpv-2.dll")).expect("r"), b"new-dll");
        assert_eq!(
            std::fs::read(target_dir.join("portable.json")).expect("r"),
            b"{\"user\":true}"
        );

        // Real mid-swap failure test: item #1 ("libmpv-2.dll") swaps first, then item #2
        // ("lunampv.exe") fails; rollback must restore BOTH files and clean up all .bak artifacts.
        let staged_v3 = tmp.path().join("staged-v3");
        std::fs::create_dir_all(&staged_v3).expect("mkdir");
        std::fs::write(staged_v3.join("libmpv-2.dll"), b"v3-dll").expect("write");
        std::fs::write(staged_v3.join("lunampv.exe"), b"v3-exe").expect("write");

        let mid_fail_plan = UpdatePlan {
            staged_root: staged_v3,
            ..plan
        };
        let mid_err = apply_windows_portable_swap_inner(&mid_fail_plan, Some("lunampv.exe"))
            .expect_err("must fail mid-swap");
        assert!(matches!(
            mid_err,
            UpdaterError::SwapFailed {
                rolled_back: true,
                ..
            }
        ));
        assert_eq!(
            std::fs::read(target_dir.join("libmpv-2.dll")).expect("r"),
            b"new-dll"
        );
        assert_eq!(
            std::fs::read(target_dir.join("lunampv.exe")).expect("r"),
            b"new-exe"
        );
        // No stale backup files left behind.
        let leftover_baks: Vec<_> = std::fs::read_dir(&target_dir)
            .expect("readdir")
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains(".bak-"))
            .collect();
        assert!(leftover_baks.is_empty());

        // Missing staged directory failure also persists UpdateApplyResult(success=false).
        let fail_plan = UpdatePlan {
            staged_root: tmp.path().join("does-not-exist"),
            ..mid_fail_plan
        };
        let err = apply_staged_swap(&fail_plan).expect_err("must fail");
        assert!(matches!(err, UpdaterError::SwapFailed { rolled_back: true, .. }));
        let failed_res = consume_apply_result(&data_dir).expect("consume").expect("some");
        assert!(!failed_res.success);
        assert!(failed_res.error.is_some());
    }

    #[test]
    fn generates_pure_ascii_detached_scripts_for_both_platforms() {
        let plan = UpdatePlan {
            parent_pid: 12345,
            target: UpdateTarget::MacosArm64,
            target_root: PathBuf::from("/Applications/LunaMPV.app"),
            staged_root: PathBuf::from("/tmp/staging/LunaMPV.app"),
            executable_path: PathBuf::from("/Applications/LunaMPV.app/Contents/MacOS/lunampv"),
            result_file: PathBuf::from("/tmp/data/update-apply-result.json"),
            from_version: "0.1.0".into(),
            to_version: "0.2.0".into(),
            to_tag: "v0.2.0".into(),
            relaunch: true,
            requires_elevation: false,
            cleanup_dir: None,
        };

        let sh = generate_macos_swap_script(&plan);
        assert!(sh.is_ascii());
        assert!(sh.contains("open -n \"$TARGET\""));
        assert!(sh.contains("mv \"$BACKUP\" \"$TARGET\""));

        let ps = generate_windows_swap_script(&plan);
        assert!(ps.is_ascii());
        assert!(ps.contains("Move-WithRetry"));
        assert!(ps.contains("portable.json"));
        assert!(ps.contains("Start-Process -FilePath $ExePath"));
    }

    #[test]
    fn parses_windows_tasklist_csv_pid_presence() {
        let alive_out = "\"lunampv.exe\",\"4242\",\"Console\",\"1\",\"95,120 K\"\r\n";
        assert!(parse_tasklist_pid_alive(alive_out, 4242));
        assert!(!parse_tasklist_pid_alive(alive_out, 424));
        assert!(!parse_tasklist_pid_alive(
            "INFO: No tasks are running which match the specified criteria.\r\n",
            4242
        ));
    }

    #[test]
    fn helper_plan_runner_swaps_cleans_up_and_writes_apply_result() {
        let tmp = TempDir::new().expect("tempdir");
        let target_app = tmp.path().join("LunaMPV.app");
        let staging_dir = tmp.path().join("staging-job");
        let staged_app = staging_dir.join("LunaMPV.app");
        let data_dir = tmp.path().join("data");
        let plan_path = staging_dir.join("update-plan.json");

        std::fs::create_dir_all(target_app.join("Contents/MacOS")).expect("mkdir");
        std::fs::write(target_app.join("Contents/MacOS/lunampv"), b"old-bin").expect("write");
        std::fs::create_dir_all(staged_app.join("Contents/MacOS")).expect("mkdir");
        std::fs::write(staged_app.join("Contents/MacOS/lunampv"), b"new-bin").expect("write");

        let plan = UpdatePlan {
            parent_pid: 0,
            target: UpdateTarget::MacosArm64,
            target_root: target_app.clone(),
            staged_root: staged_app,
            executable_path: target_app.join("Contents/MacOS/lunampv"),
            result_file: data_dir.join(APPLY_RESULT_FILE_NAME),
            from_version: "0.1.0".into(),
            to_version: "0.2.0".into(),
            to_tag: "v0.2.0".into(),
            relaunch: false,
            requires_elevation: false,
            cleanup_dir: Some(staging_dir.clone()),
        };
        std::fs::write(&plan_path, serde_json::to_vec_pretty(&plan).expect("json")).expect("write");

        assert_eq!(run_helper_with_plan(&plan_path), 0);
        assert_eq!(
            std::fs::read(target_app.join("Contents/MacOS/lunampv")).expect("read"),
            b"new-bin"
        );
        assert!(!plan_path.exists());
        assert!(!staging_dir.exists());

        let result = consume_apply_result(&data_dir).expect("consume").expect("some");
        assert!(result.success);
        assert_eq!(result.to_version, "0.2.0");
    }
}
