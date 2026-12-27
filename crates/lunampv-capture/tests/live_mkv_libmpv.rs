//! End-to-end integration test validating that our pure-Rust Live Matroska muxer +
//! HTTP chunked broadcaster plays back cleanly (video + 48 kHz stereo PCM audio) inside
//! real `libmpv` with fast startup and mid-stream viewer join.

#![cfg(target_os = "macos")]

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use lunampv_capture::audio_pcm::{TARGET_AUDIO_CHUNK_FRAMES, TARGET_AUDIO_SAMPLE_RATE};
use lunampv_capture::live_http::LiveHttpBroadcaster;
use lunampv_capture::macos::cv_buffer::OwnedCvPixelBuffer;
use lunampv_capture::macos::encoder::VideoToolboxH264Encoder;
use lunampv_capture::mkv_muxer::LiveMkvMuxer;
use lunampv_mpv::{MpvController, MpvInitConfig, find_existing_libmpv_path};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

fn make_color_bar_bgra(width: usize, height: usize, frame_idx: usize) -> Vec<u8> {
    let mut buf = vec![0u8; width * height * 4];
    let shift = (frame_idx * 8) % width;
    for y in 0..height {
        for x in 0..width {
            let sx = (x + shift) % width;
            let bar = (sx * 4) / width;
            let (b, g, r) = match bar {
                0 => (220u8, 60u8, 40u8),
                1 => (60, 210, 60),
                2 => (50, 70, 230),
                _ => (230, 220, 70),
            };
            let off = (y * width + x) * 4;
            buf[off] = b;
            buf[off + 1] = g;
            buf[off + 2] = r;
            buf[off + 3] = 255;
        }
    }
    buf
}

fn make_sine_pcm_20ms(chunk_idx: u64) -> Vec<u8> {
    let mut pcm = Vec::with_capacity(TARGET_AUDIO_CHUNK_FRAMES * 4);
    let base_sample = chunk_idx * (TARGET_AUDIO_CHUNK_FRAMES as u64);
    for i in 0..TARGET_AUDIO_CHUNK_FRAMES {
        let t = ((base_sample + i as u64) as f64) / f64::from(TARGET_AUDIO_SAMPLE_RATE);
        let sample = ((2.0 * std::f64::consts::PI * 440.0 * t).sin() * 8000.0).round() as i16;
        pcm.extend_from_slice(&sample.to_le_bytes());
        pcm.extend_from_slice(&sample.to_le_bytes());
    }
    pcm
}

#[tokio::test]
async fn real_libmpv_plays_live_http_mkv_video_and_pcm_audio() {
    const WIDTH: u32 = 640;
    const HEIGHT: u32 = 360;
    const FPS: u16 = 30;

    let kf_flag = Arc::new(AtomicBool::new(true));
    let server = LiveHttpBroadcaster::start(
        Some("127.0.0.1:0"),
        &["127.0.0.1".to_string()],
        Arc::clone(&kf_flag),
    )
    .await
    .expect("start live HTTP broadcaster");

    let live_url = server.local_url().to_string();
    let sender = server.sender();
    let stop_producer = Arc::new(AtomicBool::new(false));
    let stop_for_thread = Arc::clone(&stop_producer);
    let kf_for_thread = Arc::clone(&kf_flag);

    // Spawn a real VideoToolbox H.264 + 48kHz stereo PCM producer pumping live HTTP-MKV.
    let producer = std::thread::spawn(move || {
        let mut encoder =
            VideoToolboxH264Encoder::new(WIDTH, HEIGHT, FPS, 4_000).expect("init VideoToolbox");
        let mut muxer = LiveMkvMuxer::new(WIDTH, HEIGHT, FPS, true);
        let prebuilt_frames: Vec<OwnedCvPixelBuffer> = (0..4)
            .map(|idx| {
                let bgra = make_color_bar_bgra(WIDTH as usize, HEIGHT as usize, idx * 4);
                OwnedCvPixelBuffer::from_bgra_bytes(
                    WIDTH as usize,
                    HEIGHT as usize,
                    &bgra,
                    WIDTH as usize * 4,
                )
                .expect("create CVPixelBuffer")
            })
            .collect();
        let mut header_sent = false;
        let started = Instant::now();
        let mut frame_idx = 0usize;
        let mut audio_idx = 0u64;

        while !stop_for_thread.load(Ordering::Acquire) {
            let ts_us = (frame_idx as u64) * (1_000_000 / u64::from(FPS));
            let cv = &prebuilt_frames[frame_idx % prebuilt_frames.len()];
            let force_kf = kf_for_thread.swap(false, Ordering::AcqRel);
            let packets = encoder.encode(cv, ts_us, force_kf).expect("encode frame");
            for pkt in packets {
                if let Some(chunk) =
                    muxer.push_video_annex_b(pkt.timestamp_us, pkt.keyframe, &pkt.annex_b)
                {
                    if !header_sent
                        && let Some(hdr) = muxer.header()
                    {
                        sender.set_header(hdr.to_vec());
                        header_sent = true;
                    }
                    sender.broadcast(chunk);
                }
            }

            // Emit 20 ms PCM chunks up to current video timestamp.
            while audio_idx * 20_000 <= ts_us {
                let pcm = make_sine_pcm_20ms(audio_idx);
                if let Some(a_chunk) = muxer.push_audio_pcm(audio_idx * 20_000, &pcm) {
                    sender.broadcast(a_chunk);
                }
                audio_idx += 1;
            }

            frame_idx += 1;
            let next_target = Duration::from_micros((frame_idx as u64) * (1_000_000 / u64::from(FPS)));
            let elapsed = started.elapsed();
            if next_target > elapsed {
                std::thread::sleep(next_target - elapsed);
            }
        }
    });

    // Let producer run ~300 ms first so this test also validates mid-stream join!
    tokio::time::sleep(Duration::from_millis(300)).await;

    // Route through QuicMediaProxyManager just like `commands::mpv_open_url` does in production!
    let quic_proxy = lunampv_quic::QuicMediaProxyManager::new();
    let resolution = quic_proxy.prepare_for_url(&live_url).await;
    let proxied_url = match resolution {
        lunampv_quic::ProxyResolution::ProxiedQuic { local_url, .. } => local_url,
        other => panic!("expected ProxiedQuic for LiveHttpBroadcaster URL, got {other:?}"),
    };

    // Always validate real VideoToolbox H.264 + 48kHz PCM -> LiveMkvMuxer -> QUIC BBR stream bytes
    // (works even on hosted macOS CI runners where libmpv.2.dylib is not preinstalled).
    {
        let stripped = proxied_url
            .strip_prefix("http://")
            .expect("proxied http url");
        let (host_port, req_path) = stripped.split_once('/').expect("url path");
        let mut conn = TcpStream::connect(host_port)
            .await
            .expect("connect local QUIC proxy");
        let req = format!("GET /{req_path} HTTP/1.1\r\nHost: {host_port}\r\nConnection: close\r\n\r\n");
        conn.write_all(req.as_bytes()).await.expect("write GET");

        let mut received = Vec::new();
        let mut buf = [0u8; 8192];
        let deadline = Instant::now() + Duration::from_secs(4);
        while received.len() < 4096 && Instant::now() < deadline {
            let n = tokio::time::timeout(Duration::from_secs(2), conn.read(&mut buf))
                .await
                .expect("timed out reading QUIC live MKV stream")
                .expect("read stream");
            if n == 0 {
                break;
            }
            received.extend_from_slice(&buf[..n]);
        }
        let header_end = received
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .expect("HTTP response header terminator");
        let head_str = String::from_utf8_lossy(&received[..header_end]);
        assert!(
            head_str.starts_with("HTTP/1.1 200 OK"),
            "unexpected live HTTP status: {head_str}"
        );
        assert!(
            head_str.to_ascii_lowercase().contains("video/x-matroska"),
            "missing video/x-matroska content type: {head_str}"
        );
        // Locate EBML header magic (0x1A 0x45 0xDF 0xA3) inside the first chunked body frame.
        let body = &received[header_end + 4..];
        assert!(
            body.windows(4).any(|w| w == [0x1A, 0x45, 0xDF, 0xA3]),
            "missing EBML magic header in QUIC live MKV stream (got {} body bytes)",
            body.len()
        );
        assert!(
            body.len() >= 2048,
            "expected live H.264+PCM clusters over QUIC BBR, got only {} bytes",
            body.len()
        );
    }

    // Confirm QUIC viewer teardown decrements active viewer count cleanly before libmpv joins.
    for _ in 0..40 {
        if server.client_count() == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(server.client_count(), 0, "QUIC probe viewer should disconnect cleanly");

    if find_existing_libmpv_path().is_none() {
        eprintln!(
            "[live-mkv-test] verified VideoToolbox + MKV + QUIC BBR stream; skipping libmpv decode check because libmpv.2.dylib is not installed on this runner"
        );
        stop_producer.store(true, Ordering::Release);
        quic_proxy.stop_all();
        server.stop();
        let _ = producer.join();
        return;
    }

    let mpv = MpvController::new();
    // Rely directly on `MpvController::open_url` auto-detecting `?live=1` for low-latency tuning.
    let cfg = MpvInitConfig {
        vo: "null".to_string(),
        hwdec: "no".to_string(),
        custom_mpv_options: vec!["ao=null".to_string()],
        ..MpvInitConfig::default()
    };
    mpv.attach_and_init(0, cfg)
        .expect("initialize real headless libmpv");

    let open_t0 = Instant::now();
    mpv.open_url(&proxied_url, &HashMap::new(), None, Some("Live QUIC Test"), None)
        .expect("open live QUIC-proxied MKV URL");

    // Wait up to 4 seconds for real video & audio params to populate.
    let mut ready_ms = None;
    let mut stats = None;
    for _ in 0..80 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        let s = mpv.get_media_stats().expect("get_media_stats");
        if s.video_width == i64::from(WIDTH)
            && s.video_height == i64::from(HEIGHT)
            && s.audio_sample_rate == i64::from(TARGET_AUDIO_SAMPLE_RATE)
        {
            ready_ms = Some(open_t0.elapsed().as_millis());
            stats = Some(s);
            break;
        }
    }

    let stats = stats.expect("real libmpv did not decode live HTTP-MKV video + audio within 4s");
    eprintln!(
        "[live-mkv-test] decoded in {}ms: format={} vcodec={} {}x{} acodec={} {}Hz {}ch clients={} cache_dur={:.3}s paused_for_cache={}",
        ready_ms.unwrap_or(0),
        stats.file_format,
        stats.video_codec,
        stats.video_width,
        stats.video_height,
        stats.audio_codec,
        stats.audio_sample_rate,
        stats.audio_channels,
        server.client_count(),
        stats.cache_duration,
        stats.paused_for_cache,
    );

    assert_eq!(stats.video_width, i64::from(WIDTH));
    assert_eq!(stats.video_height, i64::from(HEIGHT));
    assert_eq!(stats.audio_sample_rate, 48_000);
    assert_eq!(stats.audio_channels, 2);
    assert_eq!(server.client_count(), 1);

    // Wait for first live frame presentation (time_pos > 0), then measure steady-state 1.0x advance.
    for _ in 0..40 {
        if mpv.telemetry().time_pos > 0.05 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let pos_before = mpv.telemetry().time_pos;
    tokio::time::sleep(Duration::from_millis(1000)).await;
    let pos_after = mpv.telemetry().time_pos;
    let stats_after = mpv.get_media_stats().expect("get_media_stats after");
    eprintln!(
        "[live-mkv-test] steady-state time_pos: {pos_before:.3}s -> {pos_after:.3}s (delta={:.3}s avsync={:.4}s cache_dur={:.3}s paused_for_cache={} vf_fps={:.1})",
        pos_after - pos_before,
        stats_after.avsync,
        stats_after.cache_duration,
        stats_after.paused_for_cache,
        stats_after.estimated_vf_fps,
    );
    assert!(
        pos_after > pos_before + 0.55,
        "expected live playback time_pos to advance near real-time: before={pos_before}, after={pos_after}"
    );

    stop_producer.store(true, Ordering::Release);
    quic_proxy.stop_all();
    server.stop();
    mpv.shutdown();
    let _ = producer.join();
}
