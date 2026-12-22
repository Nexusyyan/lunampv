//! Fast seekbar hover thumbnail extractor backed by an in-memory bounded LRU cache
//! and ffmpeg single-frame JPEG extraction.

use std::collections::{HashMap, VecDeque};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const DEFAULT_CACHE_CAPACITY: usize = 96;
const DEFAULT_THUMB_WIDTH: u32 = 160;
const MIN_THUMB_WIDTH: u32 = 80;
const MAX_THUMB_WIDTH: u32 = 480;
const FFMPEG_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_IMAGE_BYTES: usize = 512 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ThumbKey {
    path: String,
    bucket_secs: u64,
    width: u32,
}

struct LruInner {
    capacity: usize,
    map: HashMap<ThumbKey, String>,
    order: VecDeque<ThumbKey>,
}

impl LruInner {
    fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            map: HashMap::new(),
            order: VecDeque::new(),
        }
    }

    fn get(&mut self, key: &ThumbKey) -> Option<String> {
        let val = self.map.get(key)?.clone();
        if let Some(pos) = self.order.iter().position(|k| k == key) {
            self.order.remove(pos);
        }
        self.order.push_back(key.clone());
        Some(val)
    }

    fn insert(&mut self, key: ThumbKey, value: String) {
        if let Some(pos) = self.order.iter().position(|k| k == &key) {
            self.order.remove(pos);
        } else if self.map.len() >= self.capacity
            && let Some(evicted) = self.order.pop_front()
        {
            self.map.remove(&evicted);
        }
        self.order.push_back(key.clone());
        self.map.insert(key, value);
    }
}

pub struct ThumbnailExtractor {
    cache: Mutex<LruInner>,
}

impl Default for ThumbnailExtractor {
    fn default() -> Self {
        Self::new(DEFAULT_CACHE_CAPACITY)
    }
}

impl ThumbnailExtractor {
    pub fn new(capacity: usize) -> Self {
        Self {
            cache: Mutex::new(LruInner::new(capacity)),
        }
    }

    /// Extracts a hover preview thumbnail as `data:image/jpeg;base64,...`.
    /// Gracefully returns an empty string for non-local URLs, missing files,
    /// or when `ffmpeg` is unavailable.
    pub fn get_thumbnail(&self, path: &str, time_secs: f64, width: Option<u32>) -> String {
        let trimmed = path.trim();
        if !is_local_media_path(trimmed) {
            return String::new();
        }
        if !Path::new(trimmed).is_file() {
            return String::new();
        }

        let bucket_secs = quantize_time_bucket(time_secs);
        let target_width = clamp_width(width.unwrap_or(DEFAULT_THUMB_WIDTH));
        let key = ThumbKey {
            path: trimmed.to_string(),
            bucket_secs,
            width: target_width,
        };

        if let Ok(mut guard) = self.cache.lock()
            && let Some(cached) = guard.get(&key)
        {
            return cached;
        }

        let Some(jpeg_bytes) = extract_jpeg_frame(trimmed, bucket_secs, target_width) else {
            return String::new();
        };
        if jpeg_bytes.is_empty() {
            return String::new();
        }

        let data_url = format!("data:image/jpeg;base64,{}", encode_base64(&jpeg_bytes));
        if let Ok(mut guard) = self.cache.lock() {
            guard.insert(key, data_url.clone());
        }
        data_url
    }
}

pub fn quantize_time_bucket(time_secs: f64) -> u64 {
    if !time_secs.is_finite() || time_secs <= 0.0 {
        return 0;
    }
    ((time_secs / 2.0).round() as u64).saturating_mul(2)
}

pub fn clamp_width(width: u32) -> u32 {
    if width == 0 {
        DEFAULT_THUMB_WIDTH
    } else {
        width.clamp(MIN_THUMB_WIDTH, MAX_THUMB_WIDTH)
    }
}

pub fn is_local_media_path(path: &str) -> bool {
    if path.is_empty() {
        return false;
    }
    let lower = path.to_ascii_lowercase();
    for scheme in [
        "http://", "https://", "rtsp://", "rtmp://", "rtmps://", "udp://", "tcp://", "mms://",
        "data:", "file://", "edl://", "ytdl://",
    ] {
        if lower.starts_with(scheme) {
            return false;
        }
    }
    true
}

fn resolve_ffmpeg_binary() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        for candidate in [
            "/opt/homebrew/bin/ffmpeg",
            "/usr/local/bin/ffmpeg",
            "/opt/local/bin/ffmpeg",
        ] {
            let p = Path::new(candidate);
            if p.is_file() {
                return p.to_path_buf();
            }
        }
    }
    PathBuf::from("ffmpeg")
}

fn extract_jpeg_frame(path: &str, bucket_secs: u64, width: u32) -> Option<Vec<u8>> {
    let ffmpeg = resolve_ffmpeg_binary();
    let mut cmd = Command::new(ffmpeg);
    cmd.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-ss",
        &bucket_secs.to_string(),
        "-i",
        path,
        "-frames:v",
        "1",
        "-vf",
        &format!("scale={width}:-1"),
        "-f",
        "image2pipe",
        "-vcodec",
        "mjpeg",
        "-q:v",
        "6",
        "pipe:1",
    ])
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::null());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().ok()?;
    let stdout = child.stdout.take()?;

    let reader_handle = std::thread::spawn(move || {
        let mut buf = Vec::with_capacity(16 * 1024);
        let mut limited = stdout.take(MAX_IMAGE_BYTES as u64);
        let _ = limited.read_to_end(&mut buf);
        buf
    });

    let deadline = Instant::now() + FFMPEG_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };

    let bytes = reader_handle.join().ok()?;
    let exit_status = status?;
    if !exit_status.success() || bytes.len() < 4 {
        return None;
    }
    // Check JPEG SOI marker (0xFF, 0xD8).
    if bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return None;
    }
    Some(bytes)
}

pub fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let (chunks, rem) = input.as_chunks::<3>();
    for chunk in chunks {
        let n = ((chunk[0] as u32) << 16) | ((chunk[1] as u32) << 8) | (chunk[2] as u32);
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
        out.push(TABLE[(n & 0x3F) as usize] as char);
    }
    match rem.len() {
        1 => {
            let n = (rem[0] as u32) << 16;
            out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
            out.push('=');
            out.push('=');
        }
        2 => {
            let n = ((rem[0] as u32) << 16) | ((rem[1] as u32) << 8);
            out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
            out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
            out.push('=');
        }
        _ => {}
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quantize_time_buckets_to_two_second_steps() {
        assert_eq!(quantize_time_bucket(-5.0), 0);
        assert_eq!(quantize_time_bucket(f64::NAN), 0);
        assert_eq!(quantize_time_bucket(0.4), 0);
        assert_eq!(quantize_time_bucket(1.1), 2);
        assert_eq!(quantize_time_bucket(2.9), 2);
        assert_eq!(quantize_time_bucket(3.1), 4);
        assert_eq!(quantize_time_bucket(10.0), 10);
    }

    #[test]
    fn rejects_remote_urls_and_empty_paths() {
        assert!(!is_local_media_path(""));
        assert!(!is_local_media_path("https://example.com/video.mp4"));
        assert!(!is_local_media_path("http://127.0.0.1:8080/stream/abc"));
        assert!(!is_local_media_path("rtsp://example.com/live"));
        assert!(is_local_media_path("/tmp/sample.mp4"));
        assert!(is_local_media_path("C:\\Videos\\sample.mkv"));
    }

    #[test]
    fn base64_encoding_matches_rfc4648() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn lru_cache_evicts_least_recently_used() {
        let mut lru = LruInner::new(2);
        let k1 = ThumbKey {
            path: "a.mp4".into(),
            bucket_secs: 0,
            width: 160,
        };
        let k2 = ThumbKey {
            path: "a.mp4".into(),
            bucket_secs: 2,
            width: 160,
        };
        let k3 = ThumbKey {
            path: "a.mp4".into(),
            bucket_secs: 4,
            width: 160,
        };
        lru.insert(k1.clone(), "v1".into());
        lru.insert(k2.clone(), "v2".into());
        assert_eq!(lru.get(&k1).as_deref(), Some("v1"));
        lru.insert(k3.clone(), "v3".into());
        assert!(lru.get(&k2).is_none());
        assert_eq!(lru.get(&k1).as_deref(), Some("v1"));
        assert_eq!(lru.get(&k3).as_deref(), Some("v3"));
    }

    #[test]
    fn missing_file_returns_empty_string_gracefully() {
        let extractor = ThumbnailExtractor::default();
        assert_eq!(
            extractor.get_thumbnail("/nonexistent/lunampv_missing_video.mp4", 4.0, Some(160)),
            ""
        );
    }
}
