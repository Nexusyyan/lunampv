//! End-to-end integration tests for `lunampv-relay` over real loopback TCP sockets.

use std::net::SocketAddr;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use lunampv_relay::protocol::{
    ClientMessage, HealthResponse, ServerMessage, SyncAction,
};
use lunampv_relay::{RelayConfig, start_server};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

type WsClient = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn http_request(addr: SocketAddr, raw_request: &str) -> (String, String) {
    let mut stream = TcpStream::connect(addr)
        .await
        .expect("connect to relay HTTP endpoint");
    stream
        .write_all(raw_request.as_bytes())
        .await
        .expect("write HTTP request");
    stream.flush().await.expect("flush HTTP request");

    let mut response = Vec::new();
    stream
        .read_to_end(&mut response)
        .await
        .expect("read HTTP response");
    let text = String::from_utf8(response).expect("UTF-8 HTTP response");
    let (head, body) = text
        .split_once("\r\n\r\n")
        .expect("valid HTTP header/body separator");
    (head.to_string(), body.to_string())
}

async fn get_health(addr: SocketAddr) -> HealthResponse {
    let (head, body) = http_request(
        addr,
        "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(
        head.starts_with("HTTP/1.1 200 OK"),
        "expected 200 OK, got: {head}"
    );
    assert!(
        head.to_ascii_lowercase()
            .contains("content-type: application/json"),
        "expected application/json header, got: {head}"
    );
    serde_json::from_str(&body).expect("valid health JSON")
}

async fn ws_connect(addr: SocketAddr) -> WsClient {
    let url = format!("ws://{addr}/ws");
    let (ws, response) = connect_async(&url).await.expect("WebSocket handshake");
    assert_eq!(response.status().as_u16(), 101);
    ws
}

async fn send_msg(ws: &mut WsClient, msg: &ClientMessage) {
    let raw = serde_json::to_string(msg).expect("serialize client message");
    ws.send(Message::Text(raw.into()))
        .await
        .expect("send WebSocket text frame");
}

async fn recv_msg(ws: &mut WsClient) -> ServerMessage {
    let frame = tokio::time::timeout(Duration::from_secs(3), ws.next())
        .await
        .expect("timed out waiting for WebSocket frame")
        .expect("WebSocket stream unexpectedly ended")
        .expect("WebSocket frame error");

    match frame {
        Message::Text(txt) => {
            serde_json::from_str(txt.as_str()).expect("parse ServerMessage JSON")
        }
        other => panic!("expected text frame, got: {other:?}"),
    }
}

#[tokio::test]
async fn health_and_http_error_routes_work() {
    let handle = start_server(RelayConfig {
        bind: "127.0.0.1:0".to_string(),
        ..RelayConfig::default()
    })
    .await
    .expect("start relay");

    let addr = handle.local_addr();
    let health = get_health(addr).await;
    assert_eq!(health.status, "ok");
    assert_eq!(health.rooms, 0);
    assert_eq!(health.clients, 0);
    assert_eq!(health.version, "0.1.0");

    let (head_status, head_body) = http_request(
        addr,
        "HEAD /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(head_status.starts_with("HTTP/1.1 200 OK"));
    assert!(head_body.is_empty());

    let (not_found_head, not_found_body) = http_request(
        addr,
        "GET /does-not-exist HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(not_found_head.starts_with("HTTP/1.1 404 Not Found"));
    assert!(not_found_body.contains("not_found"));

    handle.shutdown().await;
}

#[tokio::test]
async fn two_client_watch_together_lifecycle_and_host_handover() {
    let handle = start_server(RelayConfig {
        bind: "127.0.0.1:0".to_string(),
        ..RelayConfig::default()
    })
    .await
    .expect("start relay");
    let addr = handle.local_addr();

    // 1. Alice connects and creates room "ab12cd" with passcode.
    let mut alice = ws_connect(addr).await;
    send_msg(
        &mut alice,
        &ClientMessage::Join {
            room: "ab12cd".to_string(),
            nickname: "Alice".to_string(),
            passcode: Some("moonlight".to_string()),
            server_token: None,
        },
    )
    .await;

    let alice_id = match recv_msg(&mut alice).await {
        ServerMessage::Welcome {
            client_id,
            room,
            is_host,
            host_id,
            members,
            ..
        } => {
            assert_eq!(room, "AB12CD");
            assert!(is_host);
            assert_eq!(host_id, client_id);
            assert_eq!(members.len(), 1);
            client_id
        }
        other => panic!("expected welcome for Alice, got {other:?}"),
    };

    let health_one = get_health(addr).await;
    assert_eq!(health_one.rooms, 1);
    assert_eq!(health_one.clients, 1);

    // 2. Bob connects and fails wrong passcode, then joins with correct passcode.
    let mut bob = ws_connect(addr).await;
    send_msg(
        &mut bob,
        &ClientMessage::Join {
            room: "AB12CD".to_string(),
            nickname: "Bob".to_string(),
            passcode: Some("wrong-pass".to_string()),
            server_token: None,
        },
    )
    .await;
    match recv_msg(&mut bob).await {
        ServerMessage::Error { code, .. } => assert_eq!(code, "invalid_passcode"),
        other => panic!("expected invalid_passcode error, got {other:?}"),
    }

    send_msg(
        &mut bob,
        &ClientMessage::Join {
            room: "AB12CD".to_string(),
            nickname: "Bob".to_string(),
            passcode: Some("moonlight".to_string()),
            server_token: None,
        },
    )
    .await;

    let bob_id = match recv_msg(&mut bob).await {
        ServerMessage::Welcome {
            client_id,
            room,
            is_host,
            host_id,
            members,
            ..
        } => {
            assert_eq!(room, "AB12CD");
            assert!(!is_host);
            assert_eq!(host_id, alice_id);
            assert_eq!(members.len(), 2);
            client_id
        }
        other => panic!("expected welcome for Bob, got {other:?}"),
    };

    match recv_msg(&mut alice).await {
        ServerMessage::MemberJoined { member, members } => {
            assert_eq!(member.client_id, bob_id);
            assert_eq!(member.nickname, "Bob");
            assert!(!member.is_host);
            assert_eq!(members.len(), 2);
        }
        other => panic!("expected member_joined for Alice, got {other:?}"),
    }

    let health_two = get_health(addr).await;
    assert_eq!(health_two.rooms, 1);
    assert_eq!(health_two.clients, 2);

    // 3. Ping / pong round-trip.
    send_msg(
        &mut bob,
        &ClientMessage::Ping {
            client_ts_ms: 1_700_000_001_234,
        },
    )
    .await;
    match recv_msg(&mut bob).await {
        ServerMessage::Pong {
            client_ts_ms,
            server_ts_ms,
        } => {
            assert_eq!(client_ts_ms, 1_700_000_001_234);
            assert!(server_ts_ms > 0);
        }
        other => panic!("expected pong for Bob, got {other:?}"),
    }

    // 4. Non-host sync is rejected.
    send_msg(
        &mut bob,
        &ClientMessage::Sync {
            action: SyncAction::Play,
            position: 10.0,
            paused: false,
            rate: 1.0,
            sent_at_ms: 1_700_000_002_000,
            media_title: None,
            stream_url: None,
        },
    )
    .await;
    match recv_msg(&mut bob).await {
        ServerMessage::Error { code, .. } => assert_eq!(code, "not_host"),
        other => panic!("expected not_host error, got {other:?}"),
    }

    // 5. Host broadcasts play, pause, seek, and rate sync events.
    let sync_cases = [
        (SyncAction::Play, 12.5, false, 1.0),
        (SyncAction::Seek, 125.75, false, 1.0),
        (SyncAction::Rate, 126.0, false, 1.25),
        (SyncAction::Pause, 130.0, true, 1.25),
    ];
    for (idx, (action, position, paused, rate)) in sync_cases.into_iter().enumerate() {
        let sent_ts = 1_700_000_003_000 + idx as u64 * 100;
        send_msg(
            &mut alice,
            &ClientMessage::Sync {
                action,
                position,
                paused,
                rate,
                sent_at_ms: sent_ts,
                media_title: Some("Sample Feature.mkv".to_string()),
                stream_url: None,
            },
        )
        .await;

        match recv_msg(&mut bob).await {
            ServerMessage::Sync {
                from_id,
                action: got_action,
                position: got_pos,
                paused: got_paused,
                rate: got_rate,
                sent_at_ms,
                server_ts_ms,
                media_title,
                ..
            } => {
                assert_eq!(from_id, alice_id);
                assert_eq!(got_action, action);
                assert!((got_pos - position).abs() < 1e-6);
                assert_eq!(got_paused, paused);
                assert!((got_rate - rate).abs() < 1e-6);
                assert_eq!(sent_at_ms, sent_ts);
                assert!(server_ts_ms > 0);
                assert_eq!(media_title.as_deref(), Some("Sample Feature.mkv"));
            }
            other => panic!("expected sync broadcast for Bob, got {other:?}"),
        }
    }

    // 6. Host sets shared HTTP Range stream URL and both receive stream_updated.
    let shared_url = "http://192.0.2.10:54321/stream/demo1?token=abcdef0123456789";
    send_msg(
        &mut alice,
        &ClientMessage::SetStream {
            stream_url: shared_url.to_string(),
            media_title: "Sample Feature.mkv".to_string(),
        },
    )
    .await;

    for peer in [&mut alice, &mut bob] {
        match recv_msg(peer).await {
            ServerMessage::StreamUpdated {
                from_id,
                stream_url,
                media_title,
            } => {
                assert_eq!(from_id, alice_id);
                assert_eq!(stream_url, shared_url);
                assert_eq!(media_title, "Sample Feature.mkv");
            }
            other => panic!("expected stream_updated, got {other:?}"),
        }
    }

    // 7. Chat and HUD reaction broadcasts.
    send_msg(
        &mut bob,
        &ClientMessage::Chat {
            text: "Looks crisp!".to_string(),
        },
    )
    .await;
    for peer in [&mut alice, &mut bob] {
        match recv_msg(peer).await {
            ServerMessage::Chat {
                from_id,
                nickname,
                text,
                server_ts_ms,
            } => {
                assert_eq!(from_id, bob_id);
                assert_eq!(nickname, "Bob");
                assert_eq!(text, "Looks crisp!");
                assert!(server_ts_ms > 0);
            }
            other => panic!("expected chat broadcast, got {other:?}"),
        }
    }

    send_msg(
        &mut alice,
        &ClientMessage::Reaction {
            emoji: "moon".to_string(),
        },
    )
    .await;
    for peer in [&mut alice, &mut bob] {
        match recv_msg(peer).await {
            ServerMessage::Reaction {
                from_id,
                nickname,
                emoji,
                server_ts_ms,
            } => {
                assert_eq!(from_id, alice_id);
                assert_eq!(nickname, "Alice");
                assert_eq!(emoji, "moon");
                assert!(server_ts_ms > 0);
            }
            other => panic!("expected reaction broadcast, got {other:?}"),
        }
    }

    // Unicode emoji reaction broadcast + invalid reaction rejection.
    send_msg(
        &mut bob,
        &ClientMessage::Reaction {
            emoji: "\u{1F525}".to_string(),
        },
    )
    .await;
    for peer in [&mut alice, &mut bob] {
        match recv_msg(peer).await {
            ServerMessage::Reaction {
                from_id,
                nickname,
                emoji,
                server_ts_ms,
            } => {
                assert_eq!(from_id, bob_id);
                assert_eq!(nickname, "Bob");
                assert_eq!(emoji, "\u{1F525}");
                assert!(server_ts_ms > 0);
            }
            other => panic!("expected unicode reaction broadcast, got {other:?}"),
        }
    }

    send_msg(
        &mut bob,
        &ClientMessage::Reaction {
            emoji: "not_an_emoji".to_string(),
        },
    )
    .await;
    match recv_msg(&mut bob).await {
        ServerMessage::Error { code, .. } => assert_eq!(code, "invalid_payload"),
        other => panic!("expected invalid_payload for invalid reaction, got {other:?}"),
    }

    // 8. Host disconnects -> automatic handover to Bob.
    let _ = alice.close(None).await;
    drop(alice);

    match recv_msg(&mut bob).await {
        ServerMessage::MemberLeft {
            client_id,
            host_id,
            members,
        } => {
            assert_eq!(client_id, alice_id);
            assert_eq!(host_id, bob_id);
            assert_eq!(members.len(), 1);
            assert_eq!(members[0].client_id, bob_id);
            assert!(members[0].is_host);
        }
        other => panic!("expected member_left with host handover, got {other:?}"),
    }

    // 9. Carol joins and verifies Bob is host and room state persisted.
    let mut carol = ws_connect(addr).await;
    send_msg(
        &mut carol,
        &ClientMessage::Join {
            room: "AB12CD".to_string(),
            nickname: "Carol".to_string(),
            passcode: Some("moonlight".to_string()),
            server_token: None,
        },
    )
    .await;
    match recv_msg(&mut carol).await {
        ServerMessage::Welcome {
            host_id,
            is_host,
            stream_url,
            media_title,
            state,
            ..
        } => {
            assert!(!is_host);
            assert_eq!(host_id, bob_id);
            assert_eq!(stream_url.as_deref(), Some(shared_url));
            assert_eq!(media_title, "Sample Feature.mkv");
            assert!(state.paused);
            assert!((state.position - 130.0).abs() < 1e-6);
        }
        other => panic!("expected welcome for Carol, got {other:?}"),
    }
    let _ = recv_msg(&mut bob).await; // member_joined for Carol

    // Bob (new host) broadcasts sync and Carol receives it.
    send_msg(
        &mut bob,
        &ClientMessage::Sync {
            action: SyncAction::Play,
            position: 131.0,
            paused: false,
            rate: 1.0,
            sent_at_ms: 1_700_000_009_000,
            media_title: None,
            stream_url: None,
        },
    )
    .await;
    match recv_msg(&mut carol).await {
        ServerMessage::Sync {
            from_id,
            action,
            paused,
            ..
        } => {
            assert_eq!(from_id, bob_id);
            assert_eq!(action, SyncAction::Play);
            assert!(!paused);
        }
        other => panic!("expected sync from new host Bob, got {other:?}"),
    }

    // 10. All remaining clients disconnect -> room is cleaned up.
    let _ = bob.close(None).await;
    let _ = carol.close(None).await;
    drop(bob);
    drop(carol);

    let mut cleaned = false;
    for _ in 0..20 {
        let h = get_health(addr).await;
        if h.rooms == 0 && h.clients == 0 {
            cleaned = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(cleaned, "expected room and client counts to drop to 0");

    handle.shutdown().await;
}

#[tokio::test]
async fn server_token_enforcement_and_explicit_host_transfer() {
    let handle = start_server(RelayConfig {
        bind: "127.0.0.1:0".to_string(),
        server_token: Some("relay-shared-secret".to_string()),
        ..RelayConfig::default()
    })
    .await
    .expect("start token-protected relay");
    let addr = handle.local_addr();

    // Missing token is rejected and socket closes.
    let mut unauth = ws_connect(addr).await;
    send_msg(
        &mut unauth,
        &ClientMessage::Join {
            room: "SECURE1".to_string(),
            nickname: "Mallory".to_string(),
            passcode: None,
            server_token: None,
        },
    )
    .await;
    match recv_msg(&mut unauth).await {
        ServerMessage::Error { code, .. } => assert_eq!(code, "invalid_server_token"),
        other => panic!("expected invalid_server_token, got {other:?}"),
    }

    // Valid token allows join and host transfer.
    let mut alice = ws_connect(addr).await;
    send_msg(
        &mut alice,
        &ClientMessage::Join {
            room: "SECURE1".to_string(),
            nickname: "Alice".to_string(),
            passcode: None,
            server_token: Some("relay-shared-secret".to_string()),
        },
    )
    .await;
    let alice_id = match recv_msg(&mut alice).await {
        ServerMessage::Welcome { client_id, .. } => client_id,
        other => panic!("expected welcome for Alice, got {other:?}"),
    };

    let mut bob = ws_connect(addr).await;
    send_msg(
        &mut bob,
        &ClientMessage::Join {
            room: "SECURE1".to_string(),
            nickname: "Bob".to_string(),
            passcode: None,
            server_token: Some("relay-shared-secret".to_string()),
        },
    )
    .await;
    let bob_id = match recv_msg(&mut bob).await {
        ServerMessage::Welcome { client_id, .. } => client_id,
        other => panic!("expected welcome for Bob, got {other:?}"),
    };
    let _ = recv_msg(&mut alice).await; // member_joined

    send_msg(
        &mut alice,
        &ClientMessage::TransferHost {
            target_id: bob_id.clone(),
        },
    )
    .await;

    for peer in [&mut alice, &mut bob] {
        match recv_msg(peer).await {
            ServerMessage::HostChanged {
                host_id,
                previous_host_id,
                members,
            } => {
                assert_eq!(host_id, bob_id);
                assert_eq!(previous_host_id, alice_id);
                assert!(members.iter().any(|m| m.client_id == bob_id && m.is_host));
                assert!(
                    members
                        .iter()
                        .any(|m| m.client_id == alice_id && !m.is_host)
                );
            }
            other => panic!("expected host_changed, got {other:?}"),
        }
    }

    // Alice is no longer host.
    send_msg(
        &mut alice,
        &ClientMessage::Sync {
            action: SyncAction::Pause,
            position: 5.0,
            paused: true,
            rate: 1.0,
            sent_at_ms: 1_700_000_010_000,
            media_title: None,
            stream_url: None,
        },
    )
    .await;
    match recv_msg(&mut alice).await {
        ServerMessage::Error { code, .. } => assert_eq!(code, "not_host"),
        other => panic!("expected not_host after transfer, got {other:?}"),
    }

    handle.shutdown().await;
}

#[tokio::test]
async fn enforces_room_limits_member_limits_and_rate_limits() {
    let handle = start_server(RelayConfig {
        bind: "127.0.0.1:0".to_string(),
        server_token: None,
        max_rooms: 1,
        max_members_per_room: 2,
        rate_limit_burst: 3.0,
        rate_limit_per_sec: 0.5,
    })
    .await
    .expect("start constrained relay");
    let addr = handle.local_addr();

    let mut c1 = ws_connect(addr).await;
    send_msg(
        &mut c1,
        &ClientMessage::Join {
            room: "ROOM1".to_string(),
            nickname: "One".to_string(),
            passcode: None,
            server_token: None,
        },
    )
    .await;
    let _ = recv_msg(&mut c1).await; // welcome

    // Exceeding max_rooms fails cleanly.
    let mut c2 = ws_connect(addr).await;
    send_msg(
        &mut c2,
        &ClientMessage::Join {
            room: "ROOM2".to_string(),
            nickname: "Two".to_string(),
            passcode: None,
            server_token: None,
        },
    )
    .await;
    match recv_msg(&mut c2).await {
        ServerMessage::Error { code, .. } => assert_eq!(code, "max_rooms_reached"),
        other => panic!("expected max_rooms_reached, got {other:?}"),
    }

    // Joining ROOM1 succeeds as 2nd member.
    send_msg(
        &mut c2,
        &ClientMessage::Join {
            room: "ROOM1".to_string(),
            nickname: "Two".to_string(),
            passcode: None,
            server_token: None,
        },
    )
    .await;
    let _ = recv_msg(&mut c2).await; // welcome
    let _ = recv_msg(&mut c1).await; // member_joined

    // 3rd member exceeds max_members_per_room.
    let mut c3 = ws_connect(addr).await;
    send_msg(
        &mut c3,
        &ClientMessage::Join {
            room: "ROOM1".to_string(),
            nickname: "Three".to_string(),
            passcode: None,
            server_token: None,
        },
    )
    .await;
    match recv_msg(&mut c3).await {
        ServerMessage::Error { code, .. } => assert_eq!(code, "room_full"),
        other => panic!("expected room_full, got {other:?}"),
    }

    // Burst rate limit on c3 (burst = 3; Join consumed 1, next 2 Pings allowed, 4th message limited).
    send_msg(&mut c3, &ClientMessage::Ping { client_ts_ms: 1 }).await;
    assert!(matches!(recv_msg(&mut c3).await, ServerMessage::Pong { .. }));
    send_msg(&mut c3, &ClientMessage::Ping { client_ts_ms: 2 }).await;
    assert!(matches!(recv_msg(&mut c3).await, ServerMessage::Pong { .. }));
    send_msg(&mut c3, &ClientMessage::Ping { client_ts_ms: 3 }).await;
    match recv_msg(&mut c3).await {
        ServerMessage::Error { code, .. } => assert_eq!(code, "rate_limited"),
        other => panic!("expected rate_limited error, got {other:?}"),
    }

    // Oversized frame (>16 KiB) is rejected without crashing the relay.
    let mut c4 = ws_connect(addr).await;
    let huge = "x".repeat(20 * 1024);
    let _ = c4.send(Message::Text(huge.into())).await;
    // Server remains healthy for existing clients.
    let health = get_health(addr).await;
    assert_eq!(health.status, "ok");
    assert_eq!(health.rooms, 1);

    handle.shutdown().await;
}
