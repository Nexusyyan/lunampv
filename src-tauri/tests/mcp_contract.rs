//! Real-binary MCP contract test spawning `lunampv --profile <tmp> mcp` over stdio
//! and asserting newline-delimited JSON-RPC framing, serverInfo, tool annotations,
//! dry_run, destructive confirm guards, audit logging, and zero stdout noise.
#![cfg(feature = "mcp")]

use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};

use serde_json::{Value, json};

fn temp_profile(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "lunampv-mcp-contract-{tag}-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

#[test]
fn mcp_stdio_lists_and_calls_annotated_tools_cleanly() {
    let profile = temp_profile("stdio");
    let mut child = Command::new(env!("CARGO_BIN_EXE_lunampv"))
        .args(["--profile", profile.to_str().unwrap(), "mcp"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn lunampv mcp");

    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));

    let mut send = |msg: Value| {
        writeln!(stdin, "{msg}").expect("write json-rpc");
        stdin.flush().expect("flush");
    };
    let mut recv = || -> Value {
        let mut line = String::new();
        let n = stdout.read_line(&mut line).expect("read json-rpc line");
        assert!(n > 0, "unexpected EOF from MCP server stdout");
        serde_json::from_str(&line)
            .unwrap_or_else(|e| panic!("stdout emitted non-JSON-RPC noise ({e}): {line:?}"))
    };

    // 1. Initialize handshake
    send(json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-11-25",
            "capabilities": {},
            "clientInfo": { "name": "lunampv-contract-test", "version": "1.0" }
        }
    }));
    let init = recv();
    assert_eq!(init["result"]["serverInfo"]["name"], "lunampv", "{init}");
    assert_eq!(
        init["result"]["serverInfo"]["version"],
        env!("CARGO_PKG_VERSION"),
        "{init}"
    );
    assert!(
        init["result"]["instructions"]
            .as_str()
            .is_some_and(|s| s.contains("doctor")),
        "expected doctor guidance in instructions: {init}"
    );

    send(json!({
        "jsonrpc": "2.0",
        "method": "notifications/initialized"
    }));

    // 2. tools/list + annotations + inputSchema
    send(json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/list"
    }));
    let list = recv();
    let tools = list["result"]["tools"].as_array().expect("tools array");
    let names: Vec<&str> = tools
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();

    for expected in [
        "doctor",
        "status",
        "tail_logs",
        "create_debug_bundle",
        "get_settings",
        "update_settings",
        "list_history",
        "clear_history",
        "get_playlist",
        "add_playlist_items",
        "clear_playlist",
        "list_plugins",
        "set_plugin_enabled",
        "uninstall_plugin",
        "list_quality_shaders",
    ] {
        assert!(
            names.contains(&expected),
            "missing expected MCP tool '{expected}': {names:?}"
        );
    }

    let doctor_tool = tools.iter().find(|t| t["name"] == "doctor").unwrap();
    assert_eq!(doctor_tool["annotations"]["readOnlyHint"], true);

    let update_tool = tools.iter().find(|t| t["name"] == "update_settings").unwrap();
    assert_eq!(update_tool["annotations"]["readOnlyHint"], false);
    assert!(update_tool["inputSchema"]["properties"]["dry_run"].is_object());

    let clear_hist_tool = tools.iter().find(|t| t["name"] == "clear_history").unwrap();
    assert_eq!(clear_hist_tool["annotations"]["readOnlyHint"], false);
    assert_eq!(clear_hist_tool["annotations"]["destructiveHint"], true);
    assert!(clear_hist_tool["inputSchema"]["properties"]["confirm"].is_object());

    // 3. Call doctor & status
    send(json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"doctor","arguments":{}}}));
    let doc_res = recv();
    assert_eq!(doc_res["result"]["structuredContent"]["ok"], true, "{doc_res}");
    assert_eq!(doc_res["result"]["structuredContent"]["data"]["healthy"], true);

    send(json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"status","arguments":{}}}));
    let st_res = recv();
    assert_eq!(st_res["result"]["structuredContent"]["ok"], true, "{st_res}");
    assert_eq!(st_res["result"]["structuredContent"]["data"]["custom_profile"], true);

    // 4. update_settings dry_run must not write; real write persists
    send(json!({"jsonrpc":"2.0","id":5,"method":"tools/call","params":{
        "name":"update_settings",
        "arguments":{"theme":"light","dry_run":true}
    }}));
    let dry_res = recv();
    assert_eq!(dry_res["result"]["structuredContent"]["data"]["dry_run"], true);
    assert!(!profile.join("settings.json").exists());

    send(json!({"jsonrpc":"2.0","id":6,"method":"tools/call","params":{
        "name":"update_settings",
        "arguments":{"theme":"light","volume":75.0}
    }}));
    let real_res = recv();
    assert_eq!(real_res["result"]["structuredContent"]["ok"], true, "{real_res}");
    assert_eq!(real_res["result"]["structuredContent"]["data"]["settings"]["theme"], "light");
    assert!(profile.join("settings.json").is_file());

    // 5. Destructive clear_history refused without confirm:true, succeeds with confirm:true
    send(json!({"jsonrpc":"2.0","id":7,"method":"tools/call","params":{
        "name":"clear_history","arguments":{}
    }}));
    let denied = recv();
    assert_eq!(denied["result"]["isError"], true, "{denied}");
    assert_eq!(
        denied["result"]["structuredContent"]["error"]["code"],
        "CONFIRMATION_REQUIRED"
    );
    assert!(denied["result"]["structuredContent"]["error"]["hint"].is_string());

    send(json!({"jsonrpc":"2.0","id":8,"method":"tools/call","params":{
        "name":"clear_history","arguments":{"confirm":true}
    }}));
    let cleared = recv();
    assert_eq!(cleared["result"]["structuredContent"]["ok"], true, "{cleared}");

    // 6. Playlist + plugins + shaders + debug bundle + audit tail_logs
    send(json!({"jsonrpc":"2.0","id":9,"method":"tools/call","params":{
        "name":"add_playlist_items","arguments":{"paths":["/tmp/clip.mp4"]}
    }}));
    assert_eq!(recv()["result"]["structuredContent"]["ok"], true);

    send(json!({"jsonrpc":"2.0","id":10,"method":"tools/call","params":{
        "name":"get_playlist","arguments":{}
    }}));
    let pl = recv();
    assert_eq!(pl["result"]["structuredContent"]["data"]["count"], 1);

    send(json!({"jsonrpc":"2.0","id":11,"method":"tools/call","params":{
        "name":"clear_playlist","arguments":{"confirm":true}
    }}));
    assert_eq!(recv()["result"]["structuredContent"]["ok"], true);

    send(json!({"jsonrpc":"2.0","id":12,"method":"tools/call","params":{
        "name":"list_plugins","arguments":{}
    }}));
    assert_eq!(recv()["result"]["structuredContent"]["ok"], true);

    send(json!({"jsonrpc":"2.0","id":13,"method":"tools/call","params":{
        "name":"set_plugin_enabled","arguments":{"plugin_id":"missing-plugin","enabled":false}
    }}));
    let not_found = recv();
    assert_eq!(not_found["result"]["isError"], true);
    assert_eq!(not_found["result"]["structuredContent"]["error"]["code"], "NOT_FOUND");

    send(json!({"jsonrpc":"2.0","id":14,"method":"tools/call","params":{
        "name":"list_quality_shaders","arguments":{"dir":profile.to_str().unwrap()}
    }}));
    assert_eq!(recv()["result"]["structuredContent"]["ok"], true);

    let bundle_out = profile.join("mcp-debug.zip");
    send(json!({"jsonrpc":"2.0","id":15,"method":"tools/call","params":{
        "name":"create_debug_bundle","arguments":{"out":bundle_out.to_str().unwrap()}
    }}));
    assert_eq!(recv()["result"]["structuredContent"]["ok"], true);
    assert!(bundle_out.is_file());

    send(json!({"jsonrpc":"2.0","id":16,"method":"tools/call","params":{
        "name":"tail_logs","arguments":{"lines":50}
    }}));
    let logs = recv();
    assert_eq!(logs["result"]["structuredContent"]["ok"], true);

    drop(stdin);
    let exit = child.wait().expect("wait mcp exit");
    assert!(exit.success(), "mcp server exited non-zero: {exit:?}");

    // After clean shutdown, verify flushed JSONL log contains MCP audit records.
    let log_dir = profile.join("logs");
    let mut found_mcp_audit = false;
    if let Ok(entries) = std::fs::read_dir(&log_dir) {
        for entry in entries.flatten() {
            if let Ok(content) = std::fs::read_to_string(entry.path()) {
                for line in content.lines() {
                    if let Ok(v) = serde_json::from_str::<Value>(line)
                        && v["target"] == "audit"
                        && v["fields"]["source"] == "mcp"
                        && v["fields"]["action"] == "update_settings"
                    {
                        found_mcp_audit = true;
                    }
                }
            }
        }
    }
    assert!(
        found_mcp_audit,
        "expected flushed MCP audit log record in {}",
        log_dir.display()
    );

    let _ = std::fs::remove_dir_all(&profile);
}
