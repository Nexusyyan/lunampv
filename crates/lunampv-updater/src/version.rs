use std::cmp::Ordering;

use semver::Version;

use crate::error::{UpdaterError, UpdaterResult};

/// Strips an optional leading `v` or `V` prefix and parses a strict SemVer version.
pub fn parse_version(raw: &str) -> UpdaterResult<Version> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    Version::parse(stripped)
        .map_err(|e| UpdaterError::InvalidVersion(raw.to_string(), e.to_string()))
}

/// Normalizes a version string without a leading `v` (e.g. `"v0.2.0"` -> `"0.2.0"`).
pub fn normalize_version(raw: &str) -> UpdaterResult<String> {
    Ok(parse_version(raw)?.to_string())
}

/// Compares `current` and `latest` using SemVer 2.0.0 precedence (stable > prerelease).
pub fn compare_versions(current: &str, latest: &str) -> UpdaterResult<Ordering> {
    let cur = parse_version(current)?;
    let lat = parse_version(latest)?;
    Ok(cur.cmp(&lat))
}

/// Returns `true` strictly when `latest` is newer than `current`.
pub fn is_newer_version(current: &str, latest: &str) -> UpdaterResult<bool> {
    Ok(compare_versions(current, latest)? == Ordering::Less)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_semver_with_v_prefix_and_prerelease() {
        assert!(is_newer_version("0.1.0", "v0.2.0").expect("cmp"));
        assert!(is_newer_version("v0.1.0", "0.1.1").expect("cmp"));
        assert!(is_newer_version("0.2.0-rc.1", "v0.2.0").expect("stable > prerelease"));
        assert!(is_newer_version("0.2.0-alpha.1", "0.2.0-beta.1").expect("cmp"));

        assert!(!is_newer_version("0.2.0", "v0.2.0").expect("equal"));
        assert!(!is_newer_version("0.2.0", "v0.2.0-rc.1").expect("prerelease older"));
        assert!(!is_newer_version("1.0.0", "0.9.9").expect("older"));

        assert_eq!(normalize_version("v1.2.3").expect("norm"), "1.2.3");
        assert!(parse_version("not-a-version").is_err());
    }
}
