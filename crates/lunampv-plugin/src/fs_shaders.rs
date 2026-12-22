use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{PluginError, PluginResult};

/// Strict read-only extension allowlist for shader, VapourSynth, danmaku, and subtitle files.
pub const ALLOWED_LOCAL_EXTENSIONS: &[&str] = &[".glsl", ".hook", ".vpy", ".xml", ".ass"];
const MAX_LISTED_FILES: usize = 1000;
const MAX_SCAN_DEPTH: usize = 3;

/// Read-only metadata entry returned by `list_local_files`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalFileEntry {
    pub name: String,
    pub path: String,
    pub extension: String,
    pub size_bytes: u64,
}

/// Safely expands `~` or `~/...` to the current user's home directory without accepting `~other`.
pub fn expand_tilde_path(raw: &str) -> PluginResult<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(PluginError::PathViolation("directory path cannot be empty".into()));
    }
    if trimmed.contains('\0') {
        return Err(PluginError::PathViolation("path contains NUL byte".into()));
    }
    if trimmed == "~" {
        return dirs::home_dir().ok_or_else(|| {
            PluginError::PathViolation("unable to resolve home directory".into())
        });
    }
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        let home = dirs::home_dir().ok_or_else(|| {
            PluginError::PathViolation("unable to resolve home directory".into())
        })?;
        return Ok(home.join(rest));
    }
    if trimmed.starts_with('~') {
        return Err(PluginError::PathViolation(
            "only current user '~/' expansion is permitted".into(),
        ));
    }
    Ok(PathBuf::from(trimmed))
}

/// Lists files in `dir` matching allowed extensions (`.glsl`, `.hook`, `.vpy`, `.xml`, `.ass`).
/// If `requested_extensions` is provided, only extensions present in BOTH `requested_extensions`
/// and `ALLOWED_LOCAL_EXTENSIONS` are returned. Read-only; never creates or modifies files.
pub fn list_local_files(
    dir: &str,
    requested_extensions: Option<&[String]>,
) -> PluginResult<Vec<LocalFileEntry>> {
    let expanded = expand_tilde_path(dir)?;
    if !expanded.exists() {
        return Ok(Vec::new());
    }
    if !expanded.is_dir() {
        return Err(PluginError::PathViolation(format!(
            "path '{}' is not a directory",
            expanded.display()
        )));
    }

    let allowed_set: HashSet<String> = match requested_extensions {
        Some(list) if !list.is_empty() => {
            let mut set = HashSet::new();
            for ext in list {
                let norm = normalize_ext(ext);
                if ALLOWED_LOCAL_EXTENSIONS.contains(&norm.as_str()) {
                    set.insert(norm);
                }
            }
            set
        }
        _ => ALLOWED_LOCAL_EXTENSIONS
            .iter()
            .map(|s| (*s).to_string())
            .collect(),
    };

    if allowed_set.is_empty() {
        return Ok(Vec::new());
    }

    let mut results = Vec::new();
    scan_dir(&expanded, 0, &allowed_set, &mut results)?;
    results.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.path.cmp(&b.path)));
    Ok(results)
}

fn scan_dir(
    dir: &Path,
    depth: usize,
    allowed: &HashSet<String>,
    out: &mut Vec<LocalFileEntry>,
) -> PluginResult<()> {
    if depth > MAX_SCAN_DEPTH || out.len() >= MAX_LISTED_FILES {
        return Ok(());
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Ok(());
    };
    for entry_res in entries {
        if out.len() >= MAX_LISTED_FILES {
            break;
        }
        let Ok(entry) = entry_res else {
            continue;
        };
        let path = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            scan_dir(&path, depth + 1, allowed, out)?;
        } else if meta.is_file() {
            let ext = path
                .extension()
                .and_then(|s| s.to_str())
                .map(|s| format!(".{}", s.to_ascii_lowercase()))
                .unwrap_or_default();
            if allowed.contains(&ext) {
                let name = path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or_default()
                    .to_string();
                out.push(LocalFileEntry {
                    name,
                    path: path.to_string_lossy().into_owned(),
                    extension: ext,
                    size_bytes: meta.len(),
                });
            }
        }
    }
    Ok(())
}

fn normalize_ext(raw: &str) -> String {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.starts_with('.') {
        trimmed
    } else {
        format!(".{trimmed}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn filters_only_allowed_extensions() {
        let tmp = TempDir::new().expect("tempdir");
        std::fs::write(tmp.path().join("anime4k.glsl"), "shader").expect("write");
        std::fs::write(tmp.path().join("krig.hook"), "hook").expect("write");
        std::fs::write(tmp.path().join("mvtools.vpy"), "vpy").expect("write");
        std::fs::write(tmp.path().join("danmaku.xml"), "<i/>").expect("write");
        std::fs::write(tmp.path().join("sub.ass"), "[Script Info]").expect("write");
        std::fs::write(tmp.path().join("secret.key"), "private").expect("write");
        std::fs::write(tmp.path().join("notes.txt"), "text").expect("write");

        let dir_str = tmp.path().to_string_lossy().into_owned();
        let all = list_local_files(&dir_str, None).expect("list all");
        assert_eq!(all.len(), 5);
        assert!(all.iter().all(|f| f.name != "secret.key" && f.name != "notes.txt"));

        // Requested subset intersects strictly with allowlist.
        let filtered = list_local_files(
            &dir_str,
            Some(&[".vpy".into(), ".key".into(), "glsl".into()]),
        )
        .expect("filtered");
        let names: Vec<&str> = filtered.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["anime4k.glsl", "mvtools.vpy"]);
    }

    #[test]
    fn expands_tilde_and_rejects_other_user_tilde() {
        assert!(expand_tilde_path("~").is_ok());
        assert!(expand_tilde_path("~/.config/mpv/shaders").is_ok());
        assert!(expand_tilde_path("~root/.ssh").is_err());
    }
}
