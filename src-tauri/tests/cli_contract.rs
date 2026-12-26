//! Real-binary CLI contract test verifying `--json` envelopes, exit codes (`0`/`1`/`2`),
//! `--profile` isolation, `dry_run`, destructive `--confirm` guards, `debug-bundle`,
//! and daily JSONL audit trail with zero stdout noise.

use std::fs::File;
use std::path::PathBuf;
use std::process::Command;

use serde_json::Value;
use zip::ZipArchive;

fn temp_profile(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "lunampv-cli-contract-{tag}-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

#[test]
fn cli_json_envelopes_exit_codes_audit_logs_and_debug_bundle() {
    let profile = temp_profile("main");
    let run = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_lunampv"))
            .args(["--json", "--profile", profile.to_str().unwrap()])
            .args(args)
            .output()
            .expect("spawn lunampv cli")
    };

    // 1. doctor --json
    let doctor = run(&["doctor"]);
    assert!(
        doctor.status.success(),
        "doctor failed: stderr={}",
        String::from_utf8_lossy(&doctor.stderr)
    );
    let doc_json: Value = serde_json::from_slice(&doctor.stdout).expect("valid doctor json");
    assert_eq!(doc_json["ok"], true);
    assert_eq!(doc_json["data"]["healthy"], true);
    assert_eq!(doc_json["data"]["version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(doc_json["data"]["custom_profile"], true);
    assert!(doc_json["data"]["checks"].as_array().is_some_and(|a| a.len() >= 6));

    // 2. status --json
    let status = run(&["status"]);
    assert!(status.status.success());
    let st_json: Value = serde_json::from_slice(&status.stdout).expect("valid status json");
    assert_eq!(st_json["ok"], true);
    assert_eq!(st_json["data"]["version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(st_json["data"]["custom_profile"], true);
    assert!(st_json["data"]["config"].is_object());
    assert!(st_json["data"]["runtime"].is_object());

    // 3. settings dry-run must not write, real write must persist and audit
    let dry = run(&["settings", "set", "--theme", "dark", "--dry-run"]);
    assert!(dry.status.success());
    let dry_json: Value = serde_json::from_slice(&dry.stdout).expect("valid dry json");
    assert_eq!(dry_json["data"]["dry_run"], true);
    assert!(!profile.join("settings.json").exists());

    let bad_val = run(&["settings", "set", "--theme", "neon-invalid"]);
    assert_eq!(bad_val.status.code(), Some(1));
    let bad_json: Value = serde_json::from_slice(&bad_val.stdout).expect("valid error envelope");
    assert_eq!(bad_json["ok"], false);
    assert_eq!(bad_json["error"]["code"], "INVALID_ARGUMENT");
    assert!(bad_json["error"]["hint"].is_string());

    let apply = run(&[
        "settings",
        "set",
        "--theme",
        "dark",
        "--locale",
        "zh-CN",
        "--keyframe-seek",
        "false",
    ]);
    assert!(apply.status.success());
    let apply_json: Value = serde_json::from_slice(&apply.stdout).expect("valid apply json");
    assert_eq!(apply_json["ok"], true);
    assert_eq!(apply_json["data"]["settings"]["theme"], "dark");
    assert_eq!(apply_json["data"]["settings"]["locale"], "zh-CN");
    assert_eq!(apply_json["data"]["settings"]["keyframe_seek"], false);
    assert!(profile.join("settings.json").is_file());

    // 4. playlist add + destructive clear requires --confirm
    let pl_add = run(&["playlist", "add", "/tmp/demo-ep1.mkv", "/tmp/demo-ep2.mkv"]);
    assert!(pl_add.status.success());
    let pl_get = run(&["playlist", "get"]);
    let pl_json: Value = serde_json::from_slice(&pl_get.stdout).expect("playlist json");
    assert_eq!(pl_json["data"]["count"], 2);

    let pl_clear_denied = run(&["playlist", "clear"]);
    assert_eq!(pl_clear_denied.status.code(), Some(1));
    let denied_json: Value = serde_json::from_slice(&pl_clear_denied.stdout).expect("denied json");
    assert_eq!(denied_json["ok"], false);
    assert_eq!(denied_json["error"]["code"], "CONFIRMATION_REQUIRED");

    let pl_clear_ok = run(&["playlist", "clear", "--confirm"]);
    assert!(pl_clear_ok.status.success());

    // 5. history destructive clear requires --confirm
    let hist_denied = run(&["history", "clear"]);
    assert_eq!(hist_denied.status.code(), Some(1));
    let hist_denied_json: Value = serde_json::from_slice(&hist_denied.stdout).expect("json");
    assert_eq!(hist_denied_json["error"]["code"], "CONFIRMATION_REQUIRED");

    let hist_ok = run(&["history", "clear", "--confirm"]);
    assert!(hist_ok.status.success());

    // 6. plugins list & missing plugin returns NOT_FOUND
    let plugins_list = run(&["plugins", "list"]);
    assert!(plugins_list.status.success());
    let plugins_missing = run(&["plugins", "set-enabled", "no-such-plugin", "--enabled", "false"]);
    assert_eq!(plugins_missing.status.code(), Some(1));
    let miss_json: Value = serde_json::from_slice(&plugins_missing.stdout).expect("miss json");
    assert_eq!(miss_json["error"]["code"], "NOT_FOUND");

    // 7. quality-lab shaders read-only query
    let shaders = run(&["quality-lab", "shaders", "--dir", profile.to_str().unwrap()]);
    assert!(shaders.status.success());
    let sh_json: Value = serde_json::from_slice(&shaders.stdout).expect("shaders json");
    assert_eq!(sh_json["ok"], true);

    // 8. logs --lines 50 verifies JSONL audit events
    let logs = run(&["logs", "--lines", "50"]);
    assert!(logs.status.success());
    let logs_json: Value = serde_json::from_slice(&logs.stdout).expect("logs json");
    let lines = logs_json["data"]["lines"].as_array().expect("lines array");
    let has_audit = lines.iter().any(|entry| {
        entry["target"] == "audit"
            && entry["fields"]["source"] == "cli"
            && entry["fields"]["action"] == "update_settings"
    });
    assert!(has_audit, "expected CLI audit event in JSONL logs: {logs_json}");

    // 9. debug-bundle exports valid redacted ZIP
    let bundle_path = profile.join("bundle.zip");
    let bundle = run(&["debug-bundle", "--out", bundle_path.to_str().unwrap()]);
    assert!(bundle.status.success());
    let bundle_json: Value = serde_json::from_slice(&bundle.stdout).expect("bundle json");
    assert_eq!(bundle_json["ok"], true);
    let archive = ZipArchive::new(File::open(&bundle_path).expect("open bundle")).expect("zip");
    let entry_names: Vec<String> = (0..archive.len())
        .map(|i| archive.name_for_index(i).unwrap_or("").to_string())
        .collect();
    for expected in [
        "version.json",
        "doctor.json",
        "status.json",
        "settings-redacted.json",
        "plugins-summary.json",
    ] {
        assert!(
            entry_names.iter().any(|n| n == expected),
            "missing {expected} in debug bundle: {entry_names:?}"
        );
    }

    // 10. Usage error returns exit code 2
    let usage_err = Command::new(env!("CARGO_BIN_EXE_lunampv"))
        .arg("--unknown-cli-flag-for-contract-test")
        .output()
        .expect("spawn usage err");
    assert_eq!(usage_err.status.code(), Some(2));

    // 11. mcp --print-config outputs ready-to-paste config JSON
    #[cfg(feature = "mcp")]
    {
        let print_cfg = Command::new(env!("CARGO_BIN_EXE_lunampv"))
            .args(["mcp", "--print-config"])
            .output()
            .expect("spawn mcp --print-config");
        assert!(print_cfg.status.success());
        let cfg_json: Value = serde_json::from_slice(&print_cfg.stdout).expect("cfg json");
        assert!(cfg_json["mcpServers"]["lunampv"]["command"].is_string());
        assert_eq!(cfg_json["mcpServers"]["lunampv"]["args"], serde_json::json!(["mcp"]));
    }

    let _ = std::fs::remove_dir_all(&profile);
}
