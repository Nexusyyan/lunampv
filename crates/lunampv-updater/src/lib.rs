pub mod checksum;
pub mod error;
pub mod notes;
pub mod platform;
pub mod swap;
pub mod updater;
pub mod verify;
pub mod version;

pub use checksum::{
    is_valid_sha256_hex, lookup_sha256, parse_sha256sums, sha256_file, verify_file_sha256,
};
pub use error::{UpdaterError, UpdaterResult};
pub use notes::{FormattedReleaseNotes, ReleaseNoteSection, parse_release_notes};
pub use platform::{
    CHECKSUMS_ASSET_NAME, DEFAULT_PROXY_PREFIXES, GITHUB_API_LATEST_URL, GITHUB_REPO_WEB_PREFIX,
    InstallCapability, REPO_NAME, REPO_OWNER, UpdateTarget, detect_install_capability,
    detect_system_proxy, is_allowed_release_url, is_macos_translocated,
    normalize_windows_proxy_server, parse_macos_scutil_proxy, parse_windows_reg_proxy_enabled,
    parse_windows_reg_sz_value, probe_directory_writable, resolve_macos_app_bundle,
};
pub use swap::{
    APPLY_RESULT_FILE_NAME, UpdateApplyResult, UpdatePlan, apply_staged_swap, consume_apply_result,
    generate_macos_swap_script, generate_windows_swap_script, maybe_run_helper_from_args,
    parse_tasklist_pid_alive, run_helper_with_plan, save_apply_result, spawn_detached_helper,
    spawn_detached_swap,
};
pub use updater::{
    StagedUpdate, UpdateCheckResult, UpdateProgress, UpdateStage, Updater, UpdaterConfig,
};
pub use verify::{
    DEFAULT_MAX_UNPACKED_BYTES, DEFAULT_MAX_ZIP_ENTRIES, DEFAULT_MIN_BINARY_BYTES, MachoArch,
    PROTECTED_USER_DATA_NAMES, PeArch, ZipLimits, extract_zip_safe, is_protected_user_data_path,
    sanitize_archive_entry_path, validate_macho_binary, validate_macos_app_bundle,
    validate_pe_binary, validate_staged_payload,
};
pub use version::{compare_versions, is_newer_version, normalize_version, parse_version};
