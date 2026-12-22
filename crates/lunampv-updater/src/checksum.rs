use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::Path;

use sha2::{Digest, Sha256};

use crate::error::{UpdaterError, UpdaterResult};

/// Parses a `SHA256SUMS.txt` file into a `filename -> lowercase_64_hex_sha256` map.
/// Handles comments (`#`), blank lines, `*` binary markers, `./` prefixes, and uppercase hex.
/// Lines with malformed digests are ignored safely.
pub fn parse_sha256sums(content: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let stripped_bom = content.strip_prefix('\u{FEFF}').unwrap_or(content);

    for raw_line in stripped_bom.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut split = line.splitn(2, |c: char| c.is_ascii_whitespace());
        let Some(hash_raw) = split.next() else {
            continue;
        };
        let Some(name_raw) = split.next() else {
            continue;
        };

        let hash = hash_raw.trim().to_ascii_lowercase();
        if !is_valid_sha256_hex(&hash) {
            continue;
        }

        let mut name = name_raw.trim();
        if let Some(after_star) = name.strip_prefix('*') {
            name = after_star;
        }
        while let Some(after_dot) = name.strip_prefix("./") {
            name = after_dot;
        }
        let basename = name
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(name)
            .trim();
        if !basename.is_empty() {
            map.insert(basename.to_string(), hash);
        }
    }

    map
}

/// Looks up the expected lowercase SHA-256 hex digest for `filename` in `SHA256SUMS.txt`.
pub fn lookup_sha256(content: &str, filename: &str) -> UpdaterResult<String> {
    let sums = parse_sha256sums(content);
    sums.get(filename).cloned().ok_or_else(|| {
        UpdaterError::ChecksumMismatch(format!(
            "asset '{filename}' not found in SHA256SUMS.txt"
        ))
    })
}

/// Streams a file from disk to compute its lowercase 64-char SHA-256 hex digest.
pub fn sha256_file(path: &Path) -> UpdaterResult<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// Computes the SHA-256 of `path` and verifies it matches `expected_hex` (case-insensitive).
pub fn verify_file_sha256(path: &Path, expected_hex: &str) -> UpdaterResult<String> {
    let expected = expected_hex.trim().to_ascii_lowercase();
    if !is_valid_sha256_hex(&expected) {
        return Err(UpdaterError::ChecksumMismatch(format!(
            "expected digest '{expected_hex}' is not a valid 64-char hex SHA-256"
        )));
    }
    let actual = sha256_file(path)?;
    if actual != expected {
        return Err(UpdaterError::ChecksumMismatch(format!(
            "SHA-256 mismatch for '{}': expected {expected}, got {actual}",
            path.display()
        )));
    }
    Ok(actual)
}

pub fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn parses_various_sha256sums_formats_and_rejects_malformed() {
        let h1 = "a".repeat(64);
        let h2 = "B".repeat(64);
        let h3 = "0123456789abcdef".repeat(4);
        let content = format!(
            "# LunaMPV checksums\n\
             \n\
             {h1}  LunaMPV-v0.2.0-macos-arm64.zip\n\
             {h2} *./LunaMPV-v0.2.0-windows-x64-portable.zip\n\
             {h3}  dist-release/LunaMPV-v0.2.0-macos-arm64.dmg\n\
             deadbeef  malformed-short.zip\n\
             zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz  non-hex.zip\n"
        );

        let map = parse_sha256sums(&content);
        assert_eq!(map.get("LunaMPV-v0.2.0-macos-arm64.zip"), Some(&h1));
        assert_eq!(
            map.get("LunaMPV-v0.2.0-windows-x64-portable.zip"),
            Some(&"b".repeat(64))
        );
        assert_eq!(map.get("LunaMPV-v0.2.0-macos-arm64.dmg"), Some(&h3));
        assert!(!map.contains_key("malformed-short.zip"));
        assert!(!map.contains_key("non-hex.zip"));
    }

    #[test]
    fn verifies_file_sha256_and_detects_tampering() {
        let tmp = TempDir::new().expect("tempdir");
        let path = tmp.path().join("payload.zip");
        std::fs::write(&path, b"lunampv-payload").expect("write");

        let digest = sha256_file(&path).expect("hash");
        assert!(verify_file_sha256(&path, &digest.to_ascii_uppercase()).is_ok());

        let wrong = "0".repeat(64);
        assert!(matches!(
            verify_file_sha256(&path, &wrong),
            Err(UpdaterError::ChecksumMismatch(_))
        ));
    }
}
