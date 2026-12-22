use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};

use zip::ZipArchive;

use crate::error::{UpdaterError, UpdaterResult};
use crate::platform::UpdateTarget;

pub const DEFAULT_MAX_ZIP_ENTRIES: usize = 2048;
pub const DEFAULT_MAX_UNPACKED_BYTES: u64 = 512 * 1024 * 1024;
pub const DEFAULT_MIN_BINARY_BYTES: u64 = 64 * 1024;

/// Top-level user-data paths that must NEVER be overwritten during an update swap.
pub const PROTECTED_USER_DATA_NAMES: &[&str] = &[
    "portable.json",
    "settings.json",
    "history.json",
    "playlist.json",
    "plugins-state.json",
    "plugin-storage",
    "lunampv-data",
    "logs",
    "update-apply-result.json",
];

/// Anti zip-bomb extraction limits.
#[derive(Debug, Clone, Copy)]
pub struct ZipLimits {
    pub max_entries: usize,
    pub max_unpacked_bytes: u64,
}

impl Default for ZipLimits {
    fn default() -> Self {
        Self {
            max_entries: DEFAULT_MAX_ZIP_ENTRIES,
            max_unpacked_bytes: DEFAULT_MAX_UNPACKED_BYTES,
        }
    }
}

/// Target Windows PE architecture for header validation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PeArch {
    X86_64,
    Arm64,
}

impl PeArch {
    fn coff_machine(self) -> u16 {
        match self {
            Self::X86_64 => 0x8664,
            Self::Arm64 => 0xAA64,
        }
    }
}

/// Target macOS Mach-O architecture for header validation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MachoArch {
    Arm64,
    X86_64,
}

impl MachoArch {
    fn cpu_type(self) -> u32 {
        match self {
            Self::Arm64 => 0x0100_000C,
            Self::X86_64 => 0x0100_0007,
        }
    }
}

/// Returns `true` if `rel_path` targets protected user data that must never be overwritten.
pub fn is_protected_user_data_path(rel_path: &Path) -> bool {
    let Some(first) = rel_path.components().next() else {
        return false;
    };
    let Component::Normal(name_os) = first else {
        return false;
    };
    let lower = name_os.to_string_lossy().to_ascii_lowercase();
    PROTECTED_USER_DATA_NAMES
        .iter()
        .any(|p| *p == lower || lower.ends_with("-data"))
}

/// Validates a relative archive entry path against zip-slip, absolute roots, and drive prefixes.
pub fn sanitize_archive_entry_path(raw: &str) -> UpdaterResult<PathBuf> {
    if raw.is_empty() {
        return Err(UpdaterError::Archive("empty archive entry path".into()));
    }
    if raw.contains('\0') {
        return Err(UpdaterError::Archive("archive path contains NUL byte".into()));
    }
    if raw.starts_with('/') || raw.starts_with('\\') {
        return Err(UpdaterError::Archive(format!(
            "rooted archive path rejected: {raw}"
        )));
    }
    let bytes = raw.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(UpdaterError::Archive(format!(
            "Windows drive prefix rejected in archive: {raw}"
        )));
    }

    let normalized = raw.replace('\\', "/");
    let mut clean = PathBuf::new();
    for seg in normalized.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(UpdaterError::Archive(format!(
                "zip-slip parent traversal rejected: {raw}"
            )));
        }
        clean.push(seg);
    }

    if clean.as_os_str().is_empty() {
        return Err(UpdaterError::Archive(format!(
            "empty normalized archive path: {raw}"
        )));
    }

    Ok(clean)
}

/// Safely extracts a release `.zip` archive into `dest_dir` with zip-slip, symlink,
/// entry-count, and unpacked-byte limits. Preserves Unix executable bits on Unix hosts.
pub fn extract_zip_safe(
    zip_path: &Path,
    dest_dir: &Path,
    limits: ZipLimits,
) -> UpdaterResult<Vec<PathBuf>> {
    let file = File::open(zip_path)?;
    let mut archive = ZipArchive::new(file)
        .map_err(|e| UpdaterError::Archive(format!("failed to open zip archive: {e}")))?;

    if archive.len() > limits.max_entries {
        return Err(UpdaterError::Archive(format!(
            "zip archive contains {} entries, exceeding limit {}",
            archive.len(),
            limits.max_entries
        )));
    }

    std::fs::create_dir_all(dest_dir)?;
    let mut extracted = Vec::new();
    let mut total_bytes: u64 = 0;

    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| UpdaterError::Archive(format!("zip entry error: {e}")))?;
        let raw_name = entry.name().to_string();

        if raw_name.starts_with("__MACOSX/") || raw_name == "__MACOSX" {
            continue;
        }

        // Reject symlink entries in zip archives.
        if let Some(mode) = entry.unix_mode()
            && (mode & 0o170000) == 0o120000
        {
            return Err(UpdaterError::Archive(format!(
                "symlink entry rejected in update archive: {raw_name}"
            )));
        }

        let trimmed = raw_name.trim_end_matches(['/', '\\']);
        if trimmed.is_empty() {
            continue;
        }

        let clean_rel = sanitize_archive_entry_path(trimmed)?;
        let out_path = dest_dir.join(&clean_rel);

        if entry.is_dir() || raw_name.ends_with('/') || raw_name.ends_with('\\') {
            std::fs::create_dir_all(&out_path)?;
            continue;
        }

        if let Some(parent) = out_path.parent() {
            std::fs::create_dir_all(parent)?;
        }

        let mut out_file = File::create(&out_path)?;
        let mut buf = [0u8; 64 * 1024];
        loop {
            let n = entry.read(&mut buf)?;
            if n == 0 {
                break;
            }
            total_bytes = total_bytes.saturating_add(n as u64);
            if total_bytes > limits.max_unpacked_bytes {
                return Err(UpdaterError::Archive(format!(
                    "zip archive exceeds unpacked size limit of {} bytes",
                    limits.max_unpacked_bytes
                )));
            }
            out_file.write_all(&buf[..n])?;
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if let Some(mode) = entry.unix_mode() {
                let perms = (mode & 0o777) | 0o600;
                let _ = std::fs::set_permissions(&out_path, std::fs::Permissions::from_mode(perms));
            }
        }

        extracted.push(out_path);
    }

    Ok(extracted)
}

/// Validates a Windows PE executable: minimum size, `MZ` header, `e_lfanew -> PE\0\0`,
/// and COFF machine architecture (`0x8664` x64 or `0xAA64` arm64).
pub fn validate_pe_binary(
    path: &Path,
    expected_arch: PeArch,
    min_bytes: u64,
) -> UpdaterResult<()> {
    let meta = std::fs::metadata(path).map_err(|e| {
        UpdaterError::InvalidBinary(format!("missing PE binary '{}': {e}", path.display()))
    })?;
    if !meta.is_file() {
        return Err(UpdaterError::InvalidBinary(format!(
            "'{}' is not a regular file",
            path.display()
        )));
    }
    if meta.len() < min_bytes || meta.len() < 64 {
        return Err(UpdaterError::InvalidBinary(format!(
            "PE binary '{}' size {} is below minimum {}",
            path.display(),
            meta.len(),
            min_bytes.max(64)
        )));
    }

    let mut file = File::open(path)?;
    let mut dos_header = [0u8; 64];
    file.read_exact(&mut dos_header)?;
    if &dos_header[0..2] != b"MZ" {
        return Err(UpdaterError::InvalidBinary(format!(
            "PE binary '{}' missing MZ magic header",
            path.display()
        )));
    }

    let e_lfanew = u32::from_le_bytes([
        dos_header[0x3C],
        dos_header[0x3D],
        dos_header[0x3E],
        dos_header[0x3F],
    ]) as u64;
    if e_lfanew.saturating_add(6) > meta.len() {
        return Err(UpdaterError::InvalidBinary(format!(
            "PE binary '{}' has out-of-bounds e_lfanew {e_lfanew}",
            path.display()
        )));
    }

    file.seek(SeekFrom::Start(e_lfanew))?;
    let mut pe_sig = [0u8; 6];
    file.read_exact(&mut pe_sig)?;
    if &pe_sig[0..4] != b"PE\0\0" {
        return Err(UpdaterError::InvalidBinary(format!(
            "PE binary '{}' missing PE signature at offset {e_lfanew}",
            path.display()
        )));
    }

    let machine = u16::from_le_bytes([pe_sig[4], pe_sig[5]]);
    let expected_machine = expected_arch.coff_machine();
    if machine != expected_machine {
        return Err(UpdaterError::InvalidBinary(format!(
            "PE binary '{}' architecture mismatch: expected 0x{expected_machine:04X}, got 0x{machine:04X}",
            path.display()
        )));
    }

    Ok(())
}

/// Validates a macOS 64-bit Mach-O or Universal Fat executable header and CPU architecture.
pub fn validate_macho_binary(
    path: &Path,
    expected_arch: MachoArch,
    min_bytes: u64,
) -> UpdaterResult<()> {
    let meta = std::fs::metadata(path).map_err(|e| {
        UpdaterError::InvalidBinary(format!("missing Mach-O binary '{}': {e}", path.display()))
    })?;
    if !meta.is_file() {
        return Err(UpdaterError::InvalidBinary(format!(
            "'{}' is not a regular file",
            path.display()
        )));
    }
    if meta.len() < min_bytes || meta.len() < 32 {
        return Err(UpdaterError::InvalidBinary(format!(
            "Mach-O binary '{}' size {} is below minimum {}",
            path.display(),
            meta.len(),
            min_bytes.max(32)
        )));
    }

    let mut file = File::open(path)?;
    let mut head = [0u8; 8];
    file.read_exact(&mut head)?;

    let magic_be = u32::from_be_bytes([head[0], head[1], head[2], head[3]]);
    let expected_cpu = expected_arch.cpu_type();

    match magic_be {
        // Little-endian 64-bit Mach-O (`0xCFFAEDFE` on disk as big-endian view of `0xFEEDFACF`).
        0xCFFA_EDFE => {
            let cpu = u32::from_le_bytes([head[4], head[5], head[6], head[7]]);
            if cpu != expected_cpu {
                return Err(UpdaterError::InvalidBinary(format!(
                    "Mach-O 64-bit CPU mismatch: expected 0x{expected_cpu:08X}, got 0x{cpu:08X}"
                )));
            }
            Ok(())
        }
        // Big-endian 64-bit Mach-O (`0xFEEDFACF`).
        0xFEED_FACF => {
            let cpu = u32::from_be_bytes([head[4], head[5], head[6], head[7]]);
            if cpu != expected_cpu {
                return Err(UpdaterError::InvalidBinary(format!(
                    "Mach-O 64-bit CPU mismatch: expected 0x{expected_cpu:08X}, got 0x{cpu:08X}"
                )));
            }
            Ok(())
        }
        // Universal Fat 32 (`0xCAFEBABE`, big-endian) or Fat 64 (`0xCAFEBABF`, big-endian).
        0xCAFE_BABE | 0xCAFE_BABF => {
            let nfat = u32::from_be_bytes([head[4], head[5], head[6], head[7]]);
            if nfat == 0 || nfat > 16 {
                return Err(UpdaterError::InvalidBinary(format!(
                    "invalid universal Mach-O slice count: {nfat}"
                )));
            }
            let entry_len = if magic_be == 0xCAFE_BABE { 20 } else { 32 };
            let mut found = false;
            for _ in 0..nfat {
                let mut entry = vec![0u8; entry_len];
                file.read_exact(&mut entry)?;
                let cpu = u32::from_be_bytes([entry[0], entry[1], entry[2], entry[3]]);
                if cpu == expected_cpu {
                    found = true;
                    break;
                }
            }
            if !found {
                return Err(UpdaterError::InvalidBinary(format!(
                    "universal Mach-O binary does not contain expected arch 0x{expected_cpu:08X}"
                )));
            }
            Ok(())
        }
        // Little-endian Universal Fat 32 (`0xBEBAFECA`) or Fat 64 (`0xBFBAFECA`).
        0xBEBA_FECA | 0xBFBA_FECA => {
            let nfat = u32::from_le_bytes([head[4], head[5], head[6], head[7]]);
            if nfat == 0 || nfat > 16 {
                return Err(UpdaterError::InvalidBinary(format!(
                    "invalid universal Mach-O slice count: {nfat}"
                )));
            }
            let entry_len = if magic_be == 0xBEBA_FECA { 20 } else { 32 };
            let mut found = false;
            for _ in 0..nfat {
                let mut entry = vec![0u8; entry_len];
                file.read_exact(&mut entry)?;
                let cpu = u32::from_le_bytes([entry[0], entry[1], entry[2], entry[3]]);
                if cpu == expected_cpu {
                    found = true;
                    break;
                }
            }
            if !found {
                return Err(UpdaterError::InvalidBinary(format!(
                    "universal Mach-O binary does not contain expected arch 0x{expected_cpu:08X}"
                )));
            }
            Ok(())
        }
        other => Err(UpdaterError::InvalidBinary(format!(
            "file '{}' is not a valid 64-bit Mach-O or Universal binary (magic 0x{other:08X})",
            path.display()
        ))),
    }
}

/// Validates a staged macOS `LunaMPV.app` bundle (`Info.plist`, Mach-O binary, optional `codesign`).
pub fn validate_macos_app_bundle(
    app_path: &Path,
    expected_arch: MachoArch,
    min_bytes: u64,
    verify_codesign: bool,
) -> UpdaterResult<()> {
    let info_plist = app_path.join("Contents/Info.plist");
    if !info_plist.is_file() {
        return Err(UpdaterError::InvalidBinary(format!(
            "staged macOS bundle missing Contents/Info.plist: {}",
            app_path.display()
        )));
    }
    let bin_path = app_path.join("Contents/MacOS/lunampv");
    validate_macho_binary(&bin_path, expected_arch, min_bytes)?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(&bin_path) {
            let mode = meta.permissions().mode();
            if (mode & 0o111) == 0 {
                let _ = std::fs::set_permissions(
                    &bin_path,
                    std::fs::Permissions::from_mode(mode | 0o755),
                );
            }
        }
    }

    if verify_codesign && cfg!(target_os = "macos") {
        let status = std::process::Command::new("codesign")
            .args(["--verify", "--deep", "--strict"])
            .arg(app_path)
            .status()
            .map_err(|e| {
                UpdaterError::InvalidBinary(format!("failed invoking codesign --verify: {e}"))
            })?;
        if !status.success() {
            return Err(UpdaterError::InvalidBinary(format!(
                "codesign --verify --deep --strict failed for '{}'",
                app_path.display()
            )));
        }
    }

    Ok(())
}

/// Locates and validates the extracted update payload root inside `staging_dir`.
/// Returns the staged `LunaMPV.app` path on macOS, or the portable directory containing
/// `lunampv.exe` on Windows.
pub fn validate_staged_payload(
    staging_dir: &Path,
    target: UpdateTarget,
    min_binary_bytes: u64,
    verify_codesign: bool,
) -> UpdaterResult<PathBuf> {
    match target {
        UpdateTarget::MacosArm64 | UpdateTarget::MacosX86_64 => {
            let arch = match target {
                UpdateTarget::MacosArm64 => MachoArch::Arm64,
                _ => MachoArch::X86_64,
            };
            let direct_app = staging_dir.join("LunaMPV.app");
            let app_path = if direct_app.is_dir() {
                direct_app
            } else {
                find_nested_dir_named(staging_dir, "LunaMPV.app").ok_or_else(|| {
                    UpdaterError::InvalidBinary(
                        "extracted macOS update archive does not contain LunaMPV.app".into(),
                    )
                })?
            };
            validate_macos_app_bundle(&app_path, arch, min_binary_bytes, verify_codesign)?;
            Ok(app_path)
        }
        UpdateTarget::WindowsX64Portable => {
            let root = if staging_dir.join("lunampv.exe").is_file() {
                staging_dir.to_path_buf()
            } else {
                find_single_subdir_containing(staging_dir, "lunampv.exe").ok_or_else(|| {
                    UpdaterError::InvalidBinary(
                        "extracted Windows portable archive does not contain lunampv.exe".into(),
                    )
                })?
            };
            validate_pe_binary(&root.join("lunampv.exe"), PeArch::X86_64, min_binary_bytes)?;
            Ok(root)
        }
    }
}

fn find_nested_dir_named(parent: &Path, target_name: &str) -> Option<PathBuf> {
    let entries = std::fs::read_dir(parent).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if path.file_name().and_then(|s| s.to_str()) == Some(target_name) {
                return Some(path);
            }
            let nested = path.join(target_name);
            if nested.is_dir() {
                return Some(nested);
            }
        }
    }
    None
}

fn find_single_subdir_containing(parent: &Path, file_name: &str) -> Option<PathBuf> {
    let entries = std::fs::read_dir(parent).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() && path.join(file_name).is_file() {
            return Some(path);
        }
    }
    None
}

#[cfg(test)]
pub(crate) mod test_fixtures {
    /// Builds a valid synthetic Windows PE binary header for testing.
    pub fn synthetic_pe(machine: u16, total_len: usize) -> Vec<u8> {
        let len = total_len.max(256);
        let mut buf = vec![0u8; len];
        buf[0] = b'M';
        buf[1] = b'Z';
        let pe_offset: u32 = 0x80;
        buf[0x3C..0x40].copy_from_slice(&pe_offset.to_le_bytes());
        let off = pe_offset as usize;
        buf[off..off + 4].copy_from_slice(b"PE\0\0");
        buf[off + 4..off + 6].copy_from_slice(&machine.to_le_bytes());
        buf
    }

    /// Builds a valid synthetic 64-bit little-endian Mach-O binary for testing.
    pub fn synthetic_macho64(cpu_type: u32, total_len: usize) -> Vec<u8> {
        let len = total_len.max(256);
        let mut buf = vec![0u8; len];
        buf[0..4].copy_from_slice(&0xFEED_FACFu32.to_le_bytes());
        buf[4..8].copy_from_slice(&cpu_type.to_le_bytes());
        buf
    }

    /// Builds a valid synthetic Universal Fat Mach-O binary for testing.
    pub fn synthetic_universal_macho(cpu_types: &[u32], total_len: usize) -> Vec<u8> {
        let len = total_len.max(256);
        let mut buf = vec![0u8; len];
        buf[0..4].copy_from_slice(&0xCAFE_BABEu32.to_be_bytes());
        buf[4..8].copy_from_slice(&(cpu_types.len() as u32).to_be_bytes());
        for (idx, cpu) in cpu_types.iter().enumerate() {
            let off = 8 + idx * 20;
            buf[off..off + 4].copy_from_slice(&cpu.to_be_bytes());
        }
        buf
    }
}

#[cfg(test)]
mod tests {
    use super::test_fixtures::*;
    use super::*;
    use tempfile::TempDir;
    use zip::write::SimpleFileOptions;

    #[test]
    fn validates_pe_headers_and_rejects_bad_magic_arch_or_truncated() {
        let tmp = TempDir::new().expect("tempdir");

        let ok_pe = tmp.path().join("ok.exe");
        std::fs::write(&ok_pe, synthetic_pe(0x8664, 1024)).expect("write");
        assert!(validate_pe_binary(&ok_pe, PeArch::X86_64, 512).is_ok());

        // Wrong arch (arm64 vs x64).
        let arm_pe = tmp.path().join("arm.exe");
        std::fs::write(&arm_pe, synthetic_pe(0xAA64, 1024)).expect("write");
        assert!(validate_pe_binary(&arm_pe, PeArch::X86_64, 512).is_err());

        // Truncated HTML error page.
        let html_pe = tmp.path().join("html.exe");
        std::fs::write(&html_pe, b"<html>502 Bad Gateway</html>").expect("write");
        assert!(validate_pe_binary(&html_pe, PeArch::X86_64, 16).is_err());

        // Valid PE below min_bytes threshold.
        assert!(validate_pe_binary(&ok_pe, PeArch::X86_64, 4096).is_err());
    }

    #[test]
    fn validates_macho64_and_universal_fat_headers() {
        let tmp = TempDir::new().expect("tempdir");

        let arm_bin = tmp.path().join("lunampv-arm64");
        std::fs::write(&arm_bin, synthetic_macho64(0x0100_000C, 1024)).expect("write");
        assert!(validate_macho_binary(&arm_bin, MachoArch::Arm64, 512).is_ok());
        assert!(validate_macho_binary(&arm_bin, MachoArch::X86_64, 512).is_err());

        let fat_bin = tmp.path().join("lunampv-fat");
        std::fs::write(
            &fat_bin,
            synthetic_universal_macho(&[0x0100_0007, 0x0100_000C], 1024),
        )
        .expect("write");
        assert!(validate_macho_binary(&fat_bin, MachoArch::Arm64, 512).is_ok());
        assert!(validate_macho_binary(&fat_bin, MachoArch::X86_64, 512).is_ok());

        let garbage = tmp.path().join("garbage");
        std::fs::write(&garbage, vec![0xDEu8; 1024]).expect("write");
        assert!(validate_macho_binary(&garbage, MachoArch::Arm64, 512).is_err());
    }

    #[test]
    fn rejects_zip_slip_and_detects_protected_user_data() {
        let tmp = TempDir::new().expect("tempdir");
        let bad_zip = tmp.path().join("slip.zip");
        let file = File::create(&bad_zip).expect("create");
        let mut writer = zip::ZipWriter::new(file);
        let opts = SimpleFileOptions::default();
        writer.start_file("../outside.txt", opts).expect("start");
        writer.write_all(b"evil").expect("write");
        writer.finish().expect("finish");

        let extract_dir = tmp.path().join("out");
        assert!(extract_zip_safe(&bad_zip, &extract_dir, ZipLimits::default()).is_err());
        assert!(!tmp.path().join("outside.txt").exists());

        assert!(is_protected_user_data_path(Path::new("portable.json")));
        assert!(is_protected_user_data_path(Path::new("lunampv-data/settings.json")));
        assert!(is_protected_user_data_path(Path::new("logs/app.log")));
        assert!(!is_protected_user_data_path(Path::new("lunampv.exe")));
        assert!(!is_protected_user_data_path(Path::new("plugins/quality-lab/index.js")));
    }
}
