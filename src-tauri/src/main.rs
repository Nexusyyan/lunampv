#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if let Some(code) = lunampv_updater::maybe_run_helper_from_args() {
        std::process::exit(code);
    }
    lunampv_lib::run();
}
