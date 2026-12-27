//! Unified single-binary entrypoint dispatching headless CLI (`--json`) and MCP (`mcp`)
//! BEFORE Tauri initializes any windows, tray icons, or single-instance locks.

use std::ffi::OsString;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use clap::{Parser, Subcommand};
use serde_json::{Value, json};

use crate::agent_core::{
    AgentCore, AppResult, DebugBundleArgs, HistoryClearArgs, HistoryListArgs, PlaylistAddArgs,
    PlaylistClearArgs, PluginToggleArgs, PluginUninstallArgs, QualityShadersArgs,
    SettingsUpdateArgs, Source, TailLogsArgs,
};
use crate::logging;

#[derive(Debug, Clone, Default)]
pub struct GuiLaunchOptions {
    pub profile: Option<PathBuf>,
    pub overlay_mode_override: Option<String>,
    pub initial_media_path: Option<String>,
}

#[derive(Parser)]
#[command(
    name = "lunampv",
    version,
    about = "LunaMPV native desktop video player, CLI, and MCP server"
)]
struct Cli {
    /// Emit a single machine-readable JSON envelope on stdout.
    #[arg(long, global = true)]
    json: bool,

    /// Isolated profile directory for config, history, playlist, plugins, logs, and locks.
    #[arg(long, global = true, env = "LUNAMPV_PROFILE")]
    profile: Option<PathBuf>,

    /// Windows video overlay mode override when launching the desktop GUI ("single" or "owned").
    #[arg(long)]
    overlay_mode: Option<String>,

    /// Media file path or stream URL to open immediately when launching the desktop GUI.
    #[arg(long)]
    file: Option<String>,

    /// Optional positional media file path when invoked via OS file association.
    media_path: Option<String>,

    #[command(subcommand)]
    cmd: Option<Cmd>,
}

#[derive(Subcommand)]
enum Cmd {
    /// Run read-only self-diagnostics with remediation hints.
    Doctor,
    /// Print a redacted runtime, config, library, plugin, and relay snapshot.
    Status,
    /// Tail structured JSONL logs.
    Logs(TailLogsArgs),
    /// Export a redacted diagnostic ZIP bundle.
    DebugBundle(DebugBundleArgs),
    /// Read or update persisted application settings.
    #[command(subcommand)]
    Settings(SettingsCmd),
    /// Query or clear playback history.
    #[command(subcommand)]
    History(HistoryCmd),
    /// Query or update the persisted playlist queue.
    #[command(subcommand)]
    Playlist(PlaylistCmd),
    /// Inspect, toggle, or uninstall plugins.
    #[command(subcommand)]
    Plugins(PluginsCmd),
    /// Quality Lab inspection commands.
    #[command(subcommand)]
    QualityLab(QualityLabCmd),
    /// Native screen/window live capture inspection commands.
    #[command(subcommand)]
    Capture(CaptureCmd),
    #[cfg(feature = "mcp")]
    /// Serve the official rmcp stdio MCP server (stdout is reserved for JSON-RPC frames).
    Mcp {
        /// Print a ready-to-paste MCP client configuration snippet and exit.
        #[arg(long)]
        print_config: bool,
    },
}

#[derive(Subcommand)]
enum SettingsCmd {
    /// Show redacted settings.
    Get,
    /// Update settings fields (supports --dry-run).
    Set(Box<SettingsUpdateArgs>),
}

#[derive(Subcommand)]
enum HistoryCmd {
    /// List recent playback history.
    List(HistoryListArgs),
    /// Clear playback history (requires --confirm unless --dry-run).
    Clear(HistoryClearArgs),
}

#[derive(Subcommand)]
enum PlaylistCmd {
    /// Show current playlist queue.
    Get,
    /// Append media paths or URLs (supports --dry-run).
    Add(PlaylistAddArgs),
    /// Clear playlist queue (requires --confirm unless --dry-run).
    Clear(PlaylistClearArgs),
}

#[derive(Subcommand)]
enum PluginsCmd {
    /// List discovered plugins and capability grants.
    List,
    /// Enable or disable a plugin by ID (supports --dry-run).
    SetEnabled(PluginToggleArgs),
    /// Uninstall a user-installed plugin (requires --confirm unless --dry-run).
    Uninstall(PluginUninstallArgs),
}

#[derive(Subcommand)]
enum QualityLabCmd {
    /// List local GLSL shaders and VapourSynth scripts.
    Shaders(QualityShadersArgs),
}

#[derive(Subcommand)]
enum CaptureCmd {
    /// List currently shareable local windows and displays.
    Sources,
}

/// Filters out macOS LaunchServices `-psn_*` process serial arguments before clap parsing.
fn sanitized_os_args() -> Vec<OsString> {
    let mut raw: Vec<OsString> = std::env::args_os().collect();
    if raw.len() <= 1 {
        return raw;
    }
    let exe = raw.remove(0);
    let mut filtered = Vec::with_capacity(raw.len() + 1);
    filtered.push(exe);
    for arg in raw {
        if let Some(s) = arg.to_str()
            && s.starts_with("-psn_")
        {
            continue;
        }
        filtered.push(arg);
    }
    filtered
}

/// On Windows release builds (`windows_subsystem = "windows"`), attaches to the parent console
/// for human/CLI subcommands so stdout/stderr appear in terminals. Never called for `mcp` stdio
/// mode or desktop GUI launches.
#[cfg(target_os = "windows")]
fn attach_parent_console_if_needed(raw_args: &[OsString]) {
    let args: Vec<String> = raw_args
        .iter()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    if args.is_empty() {
        return;
    }
    let has_mcp = args.iter().any(|a| a == "mcp");
    let has_print_config = args.iter().any(|a| a == "--print-config");
    if has_mcp && !has_print_config {
        return;
    }
    let is_cli_mode = args.iter().any(|a| {
        matches!(
            a.as_str(),
            "doctor"
                | "status"
                | "logs"
                | "debug-bundle"
                | "settings"
                | "history"
                | "playlist"
                | "plugins"
                | "quality-lab"
                | "capture"
                | "mcp"
                | "--help"
                | "-h"
                | "--version"
                | "-V"
                | "--json"
        )
    });
    if !is_cli_mode {
        return;
    }
    use windows::Win32::System::Console::{ATTACH_PARENT_PROCESS, AttachConsole};
    unsafe {
        let _ = AttachConsole(ATTACH_PARENT_PROCESS);
    }
}

#[cfg(not(target_os = "windows"))]
fn attach_parent_console_if_needed(_raw_args: &[OsString]) {}

fn emit(json_mode: bool, result: AppResult) -> ExitCode {
    match result {
        Ok(data) => {
            let out: Value = if json_mode {
                json!({ "ok": true, "data": data })
            } else {
                data
            };
            println!("{}", serde_json::to_string_pretty(&out).unwrap_or_default());
            ExitCode::SUCCESS
        }
        Err(err) => {
            if json_mode {
                println!("{}", err.to_json());
            } else {
                eprintln!("error [{}]: {}\nhint: {}", err.code, err.message, err.hint);
            }
            ExitCode::from(1)
        }
    }
}

pub fn run_entrypoint() -> ExitCode {
    let args = sanitized_os_args();
    attach_parent_console_if_needed(&args);

    let cli = match Cli::try_parse_from(&args) {
        Ok(parsed) => parsed,
        Err(err) => {
            let exit_code = err.exit_code();
            let _ = err.print();
            return ExitCode::from(u8::try_from(exit_code).unwrap_or(2));
        }
    };

    let Some(cmd) = cli.cmd else {
        let opts = GuiLaunchOptions {
            profile: cli.profile,
            overlay_mode_override: cli.overlay_mode,
            initial_media_path: cli.file.or(cli.media_path),
        };
        crate::run_gui(opts);
        return ExitCode::SUCCESS;
    };

    #[cfg(feature = "mcp")]
    if let Cmd::Mcp { print_config: true } = cmd {
        let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("lunampv"));
        let cfg = json!({
            "mcpServers": {
                "lunampv": {
                    "command": exe.display().to_string(),
                    "args": ["mcp"]
                }
            }
        });
        println!("{}", serde_json::to_string_pretty(&cfg).unwrap_or_default());
        return ExitCode::SUCCESS;
    }

    let core = match AgentCore::open(cli.profile.as_deref()) {
        Ok(c) => Arc::new(c),
        Err(err) => return emit(cli.json, Err(err)),
    };
    let _log_guard = logging::init_logging(&core.log_dir());

    match cmd {
        Cmd::Doctor => emit(cli.json, core.doctor()),
        Cmd::Status => emit(cli.json, core.status()),
        Cmd::Logs(req) => emit(cli.json, core.tail_logs(&req)),
        Cmd::DebugBundle(req) => emit(cli.json, core.debug_bundle(&req, Source::Cli)),
        Cmd::Settings(SettingsCmd::Get) => emit(cli.json, core.get_settings()),
        Cmd::Settings(SettingsCmd::Set(req)) => {
            emit(cli.json, core.update_settings(&req, Source::Cli))
        }
        Cmd::History(HistoryCmd::List(req)) => emit(cli.json, core.list_history(&req)),
        Cmd::History(HistoryCmd::Clear(req)) => {
            emit(cli.json, core.clear_history(&req, Source::Cli))
        }
        Cmd::Playlist(PlaylistCmd::Get) => emit(cli.json, core.get_playlist()),
        Cmd::Playlist(PlaylistCmd::Add(req)) => {
            emit(cli.json, core.add_playlist(&req, Source::Cli))
        }
        Cmd::Playlist(PlaylistCmd::Clear(req)) => {
            emit(cli.json, core.clear_playlist(&req, Source::Cli))
        }
        Cmd::Plugins(PluginsCmd::List) => emit(cli.json, core.list_plugins()),
        Cmd::Plugins(PluginsCmd::SetEnabled(req)) => {
            emit(cli.json, core.set_plugin_enabled(&req, Source::Cli))
        }
        Cmd::Plugins(PluginsCmd::Uninstall(req)) => {
            emit(cli.json, core.uninstall_plugin(&req, Source::Cli))
        }
        Cmd::QualityLab(QualityLabCmd::Shaders(req)) => {
            emit(cli.json, core.list_quality_shaders(&req))
        }
        Cmd::Capture(CaptureCmd::Sources) => emit(cli.json, core.list_capture_sources()),
        #[cfg(feature = "mcp")]
        Cmd::Mcp {
            print_config: false,
        } => {
            let rt = match tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
            {
                Ok(rt) => rt,
                Err(e) => {
                    tracing::error!(error = %e, "failed to create tokio runtime for mcp server");
                    return ExitCode::from(1);
                }
            };
            match rt.block_on(crate::mcp::serve(core)) {
                Ok(()) => ExitCode::SUCCESS,
                Err(e) => {
                    tracing::error!(error = %e, "mcp server failed");
                    ExitCode::from(1)
                }
            }
        }
        #[cfg(feature = "mcp")]
        Cmd::Mcp { print_config: true } => ExitCode::SUCCESS,
    }
}
