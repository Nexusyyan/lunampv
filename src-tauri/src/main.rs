#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::process::ExitCode;

fn main() -> ExitCode {
    if let Some(code) = lunampv_updater::maybe_run_helper_from_args() {
        return ExitCode::from(u8::try_from(code).unwrap_or(1));
    }
    lunampv_lib::cli::run_entrypoint()
}
