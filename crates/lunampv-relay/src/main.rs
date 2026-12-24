//! Standalone CLI binary for the LunaMPV Watch Together WebSocket relay.

use std::env;
use std::process::ExitCode;

use lunampv_relay::protocol::RELAY_VERSION;
use lunampv_relay::{
    DEFAULT_BIND_ADDR, DEFAULT_MAX_MEMBERS_PER_ROOM, DEFAULT_MAX_ROOMS, RelayConfig,
    run_with_shutdown,
};
use tracing::error;
use tracing_subscriber::EnvFilter;

#[derive(Debug, PartialEq)]
enum CliAction {
    Run(RelayConfig),
    ShowHelp,
    ShowVersion,
}

fn usage_text() -> &'static str {
    concat!(
        "lunampv-relay - Lightweight WebSocket room relay for LunaMPV Watch Together\n\n",
        "USAGE:\n",
        "  lunampv-relay [OPTIONS]\n\n",
        "OPTIONS:\n",
        "  --bind <ADDR>                   TCP listen address [env: LUNAMPV_RELAY_BIND, default: 0.0.0.0:8787]\n",
        "  --server-token <TOKEN>          Optional shared access token [env: LUNAMPV_RELAY_TOKEN]\n",
        "  --max-rooms <N>                 Maximum concurrent rooms [env: LUNAMPV_RELAY_MAX_ROOMS, default: 64]\n",
        "  --max-members-per-room <N>      Maximum members per room [env: LUNAMPV_RELAY_MAX_MEMBERS, default: 16]\n",
        "  -h, --help                      Print this help message\n",
        "  -V, --version                   Print version information\n",
    )
}

fn parse_cli<I, F>(args: I, mut get_env: F) -> Result<CliAction, String>
where
    I: IntoIterator<Item = String>,
    F: FnMut(&str) -> Option<String>,
{
    let mut config = RelayConfig::default();

    if let Some(bind) = get_env("LUNAMPV_RELAY_BIND").filter(|s| !s.trim().is_empty()) {
        config.bind = bind.trim().to_string();
    } else {
        config.bind = DEFAULT_BIND_ADDR.to_string();
    }

    if let Some(tok) = get_env("LUNAMPV_RELAY_TOKEN").filter(|s| !s.trim().is_empty()) {
        config.server_token = Some(tok.trim().to_string());
    }

    if let Some(raw) = get_env("LUNAMPV_RELAY_MAX_ROOMS").filter(|s| !s.trim().is_empty()) {
        config.max_rooms = parse_positive_usize("--max-rooms", &raw)?;
    } else {
        config.max_rooms = DEFAULT_MAX_ROOMS;
    }

    if let Some(raw) = get_env("LUNAMPV_RELAY_MAX_MEMBERS").filter(|s| !s.trim().is_empty()) {
        config.max_members_per_room = parse_positive_usize("--max-members-per-room", &raw)?;
    } else {
        config.max_members_per_room = DEFAULT_MAX_MEMBERS_PER_ROOM;
    }

    let mut iter = args.into_iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "-h" | "--help" => return Ok(CliAction::ShowHelp),
            "-V" | "--version" => return Ok(CliAction::ShowVersion),
            "--bind" => {
                let val = iter
                    .next()
                    .ok_or_else(|| "missing value for --bind".to_string())?;
                config.bind = val;
            }
            "--server-token" => {
                let val = iter
                    .next()
                    .ok_or_else(|| "missing value for --server-token".to_string())?;
                config.server_token = if val.trim().is_empty() {
                    None
                } else {
                    Some(val)
                };
            }
            "--max-rooms" => {
                let val = iter
                    .next()
                    .ok_or_else(|| "missing value for --max-rooms".to_string())?;
                config.max_rooms = parse_positive_usize("--max-rooms", &val)?;
            }
            "--max-members-per-room" => {
                let val = iter
                    .next()
                    .ok_or_else(|| "missing value for --max-members-per-room".to_string())?;
                config.max_members_per_room =
                    parse_positive_usize("--max-members-per-room", &val)?;
            }
            other => {
                if let Some(val) = other.strip_prefix("--bind=") {
                    config.bind = val.to_string();
                } else if let Some(val) = other.strip_prefix("--server-token=") {
                    config.server_token = if val.trim().is_empty() {
                        None
                    } else {
                        Some(val.to_string())
                    };
                } else if let Some(val) = other.strip_prefix("--max-rooms=") {
                    config.max_rooms = parse_positive_usize("--max-rooms", val)?;
                } else if let Some(val) = other.strip_prefix("--max-members-per-room=") {
                    config.max_members_per_room =
                        parse_positive_usize("--max-members-per-room", val)?;
                } else {
                    return Err(format!("unknown argument: {other}"));
                }
            }
        }
    }

    Ok(CliAction::Run(config))
}

fn parse_positive_usize(flag: &str, raw: &str) -> Result<usize, String> {
    let parsed = raw
        .trim()
        .parse::<usize>()
        .map_err(|_| format!("invalid integer for {flag}: '{raw}'"))?;
    if parsed == 0 {
        return Err(format!("{flag} must be greater than 0"));
    }
    Ok(parsed)
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut sigterm = match signal(SignalKind::terminate()) {
            Ok(s) => s,
            Err(_) => {
                ctrl_c.await;
                return;
            }
        };
        tokio::select! {
            _ = ctrl_c => {}
            _ = sigterm.recv() => {}
        }
    }

    #[cfg(not(unix))]
    {
        ctrl_c.await;
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    let action = match parse_cli(env::args().skip(1), |k| env::var(k).ok()) {
        Ok(action) => action,
        Err(msg) => {
            eprintln!("error: {msg}\n\n{}", usage_text());
            return ExitCode::from(2);
        }
    };

    let config = match action {
        CliAction::ShowHelp => {
            print!("{}", usage_text());
            return ExitCode::SUCCESS;
        }
        CliAction::ShowVersion => {
            println!("lunampv-relay {RELAY_VERSION}");
            return ExitCode::SUCCESS;
        }
        CliAction::Run(cfg) => cfg,
    };

    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(filter)
        .with_target(false)
        .init();

    if let Err(err) = run_with_shutdown(config, shutdown_signal()).await {
        error!(error = %err, "lunampv-relay exited with error");
        return ExitCode::FAILURE;
    }

    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_flags_override_environment_variables() {
        let env_fn = |key: &str| match key {
            "LUNAMPV_RELAY_BIND" => Some("127.0.0.1:9999".to_string()),
            "LUNAMPV_RELAY_TOKEN" => Some("env-token".to_string()),
            "LUNAMPV_RELAY_MAX_ROOMS" => Some("10".to_string()),
            "LUNAMPV_RELAY_MAX_MEMBERS" => Some("4".to_string()),
            _ => None,
        };

        let parsed = parse_cli(
            [
                "--bind",
                "127.0.0.1:8787",
                "--max-rooms=32",
                "--max-members-per-room",
                "8",
            ]
            .into_iter()
            .map(String::from),
            env_fn,
        )
        .expect("parse succeeds");

        match parsed {
            CliAction::Run(cfg) => {
                assert_eq!(cfg.bind, "127.0.0.1:8787");
                assert_eq!(cfg.server_token.as_deref(), Some("env-token"));
                assert_eq!(cfg.max_rooms, 32);
                assert_eq!(cfg.max_members_per_room, 8);
            }
            other => panic!("unexpected action: {other:?}"),
        }
    }

    #[test]
    fn cli_rejects_zero_limits_and_unknown_flags() {
        assert!(parse_cli(["--max-rooms=0".to_string()], |_| None).is_err());
        assert!(parse_cli(["--bogus".to_string()], |_| None).is_err());
        assert_eq!(
            parse_cli(["--help".to_string()], |_| None),
            Ok(CliAction::ShowHelp)
        );
        assert_eq!(
            parse_cli(["--version".to_string()], |_| None),
            Ok(CliAction::ShowVersion)
        );
    }
}
