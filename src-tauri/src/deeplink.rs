//! Custom `lunampv://` URL scheme parser and external media open sanitizer.
//!
//! Supports IINA-compatible browser bookmarklets such as:
//!   `javascript:location.href='lunampv://weblink?url='+encodeURIComponent(location.href)`
//! as well as `lunampv://open?url=...`, `lunampv://play?url=...`, and direct
//! `lunampv://https://...` shorthands.
//!
//! Security model (fail-closed):
//! - Untrusted `lunampv://` invocations may ONLY target safe network schemes
//!   (`http`, `https`, `rtsp`, `rtsps`, `rtmp`, `rtmps`, `mms`, `mmsh`) with a
//!   non-empty host. Local `file://` URLs, bare filesystem paths, `javascript:`,
//!   `data:`, `edl://`, `avdevice://`, and arbitrary `mpv_*` flags are rejected.
//! - Direct OS file-open invocations (Finder double-click / Explorer open / CLI
//!   positional args) continue to accept local paths and safe network URLs.

use serde::{Deserialize, Serialize};

const MAX_EXTERNAL_TARGET_BYTES: usize = 8192;
const MAX_TITLE_CHARS: usize = 256;
const MAX_START_TIME_SECS: f64 = 86_400.0 * 7.0;

const ALLOWED_NETWORK_SCHEMES: &[&str] = &[
    "http", "https", "rtsp", "rtsps", "rtmp", "rtmps", "mms", "mmsh",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct OpenMediaPayload {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_time: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

impl OpenMediaPayload {
    pub fn from_path(path: String) -> Self {
        Self {
            path,
            start_time: None,
            title: None,
        }
    }
}

pub fn is_lunampv_scheme(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed
        .get(..10)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("lunampv://"))
}

fn contains_control_chars(value: &str) -> bool {
    value
        .bytes()
        .any(|b| b < 0x20 || b == 0x7f)
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Strictly decodes `%XX` UTF-8 escape sequences without altering literal `+`
/// characters (which commonly appear in unencoded URLs and media filenames).
fn percent_decode_strict(input: &str) -> Result<String, String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err("truncated percent-encoding in deep link".to_string());
            }
            let hi = hex_nibble(bytes[i + 1])
                .ok_or_else(|| "invalid hex digit in percent-encoding".to_string())?;
            let lo = hex_nibble(bytes[i + 2])
                .ok_or_else(|| "invalid hex digit in percent-encoding".to_string())?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "deep link parameter is not valid UTF-8".to_string())
}

fn validate_network_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("target URL is empty".to_string());
    }
    if trimmed.len() > MAX_EXTERNAL_TARGET_BYTES {
        return Err("target URL exceeds maximum allowed length".to_string());
    }
    if contains_control_chars(trimmed) {
        return Err("target URL contains forbidden control characters".to_string());
    }

    let Some(sep) = trimmed.find("://") else {
        return Err("target URL must include an explicit network scheme".to_string());
    };
    let scheme = &trimmed[..sep];
    if !ALLOWED_NETWORK_SCHEMES
        .iter()
        .any(|allowed| scheme.eq_ignore_ascii_case(allowed))
    {
        return Err(format!("unsupported or blocked deep-link scheme: {scheme}"));
    }

    let after_scheme = &trimmed[sep + 3..];
    let authority_end = after_scheme
        .find(['/', '?', '#'])
        .unwrap_or(after_scheme.len());
    let authority = &after_scheme[..authority_end];
    let host_part = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host);
    let host = if let Some(rest) = host_part.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        host_part.split(':').next().unwrap_or("")
    };
    if host.is_empty() {
        return Err("target URL is missing a valid host".to_string());
    }

    Ok(trimmed.to_string())
}

fn sanitize_title(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .filter(|ch| !ch.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(MAX_TITLE_CHARS)
        .collect();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

fn parse_start_time(raw: &str) -> Option<f64> {
    let secs = raw.trim().parse::<f64>().ok()?;
    if secs.is_finite() && (0.0..=MAX_START_TIME_SECS).contains(&secs) {
        Some(secs)
    } else {
        None
    }
}

/// Parses a `lunampv://` deep link into a validated `OpenMediaPayload`.
pub fn parse_lunampv_deeplink(raw: &str) -> Result<OpenMediaPayload, String> {
    let trimmed = raw.trim();
    if trimmed.len() > MAX_EXTERNAL_TARGET_BYTES {
        return Err("deep link exceeds maximum allowed length".to_string());
    }
    if contains_control_chars(trimmed) {
        return Err("deep link contains forbidden control characters".to_string());
    }
    if !is_lunampv_scheme(trimmed) {
        return Err("URL does not use the lunampv:// scheme".to_string());
    }

    let rest = &trimmed[10..];
    if rest.is_empty() {
        return Err("deep link is missing target URL".to_string());
    }

    // Direct shorthand: `lunampv://https://www.bilibili.com/video/BV1...`
    if let Some(sep) = rest.find("://") {
        let candidate_scheme = &rest[..sep];
        if ALLOWED_NETWORK_SCHEMES
            .iter()
            .any(|allowed| candidate_scheme.eq_ignore_ascii_case(allowed))
        {
            let target = validate_network_url(rest)?;
            return Ok(OpenMediaPayload::from_path(target));
        }
    }

    // Standard action + query form: `lunampv://weblink?url=<encoded>[&start=N][&title=...]`
    let (action_raw, query_raw) = match rest.split_once('?') {
        Some((head, tail)) => (head, tail),
        None => {
            return Err("deep link is missing query parameters (?url=...)".to_string());
        }
    };
    let action = action_raw.trim_matches('/');
    if !action.is_empty()
        && !action.eq_ignore_ascii_case("weblink")
        && !action.eq_ignore_ascii_case("open")
        && !action.eq_ignore_ascii_case("play")
    {
        return Err(format!("unsupported lunampv:// action: {action}"));
    }

    // Strip any fragment on the outer deep-link URI only if not percent-encoded.
    let query = query_raw.split('#').next().unwrap_or("");
    let mut url_param: Option<String> = None;
    let mut start_time: Option<f64> = None;
    let mut title: Option<String> = None;

    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let Some((key_raw, val_raw)) = pair.split_once('=') else {
            continue;
        };
        let key = percent_decode_strict(key_raw)?.to_ascii_lowercase();
        match key.as_str() {
            "url" => {
                if url_param.is_none() {
                    url_param = Some(percent_decode_strict(val_raw)?);
                }
            }
            "start" | "t" => {
                if start_time.is_none()
                    && let Ok(decoded) = percent_decode_strict(val_raw)
                {
                    start_time = parse_start_time(&decoded);
                }
            }
            "title" => {
                if title.is_none()
                    && let Ok(decoded) = percent_decode_strict(val_raw)
                {
                    title = sanitize_title(&decoded);
                }
            }
            // Intentionally ignore unknown or `mpv_*` parameters to prevent option injection.
            _ => {}
        }
    }

    let raw_target =
        url_param.ok_or_else(|| "deep link is missing required 'url' query parameter".to_string())?;
    let validated_url = validate_network_url(&raw_target)?;

    Ok(OpenMediaPayload {
        path: validated_url,
        start_time,
        title,
    })
}

/// Resolves any external open argument arriving from macOS `RunEvent::Opened`,
/// Windows URL protocol / Explorer association, or CLI `--file` / positional args.
pub fn resolve_external_open(raw: &str) -> Result<OpenMediaPayload, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("external open target is empty".to_string());
    }
    if trimmed.len() > MAX_EXTERNAL_TARGET_BYTES {
        return Err("external open target exceeds maximum allowed length".to_string());
    }
    if contains_control_chars(trimmed) {
        return Err("external open target contains forbidden control characters".to_string());
    }

    if is_lunampv_scheme(trimmed) {
        return parse_lunampv_deeplink(trimmed);
    }

    // Handle direct `file://` URLs cleanly if passed via CLI or OS open events.
    if let Some(prefix) = trimmed.get(..7)
        && prefix.eq_ignore_ascii_case("file://")
    {
        let parsed = tauri::Url::parse(trimmed)
            .map_err(|e| format!("invalid file:// URL: {e}"))?;
        let file_path = parsed
            .to_file_path()
            .map_err(|_| "file:// URL cannot be converted to a local path".to_string())?;
        return Ok(OpenMediaPayload::from_path(
            file_path.to_string_lossy().into_owned(),
        ));
    }

    // Validate explicit network URLs if a URI scheme is present (excluding Windows drive paths like `C:\...`).
    if let Some(sep) = trimmed.find("://") {
        let scheme = &trimmed[..sep];
        if !scheme.is_empty()
            && scheme
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
        {
            let validated = validate_network_url(trimmed)?;
            return Ok(OpenMediaPayload::from_path(validated));
        }
    }

    Ok(OpenMediaPayload::from_path(trimmed.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_iina_style_weblink_bookmarklet() {
        let input = "lunampv://weblink?url=https%3A%2F%2Fwww.bilibili.com%2Fvideo%2FBV1xx411c7mD%3Fp%3D2%26t%3D45";
        let resolved = resolve_external_open(input).expect("valid weblink should parse");
        assert_eq!(
            resolved,
            OpenMediaPayload {
                path: "https://www.bilibili.com/video/BV1xx411c7mD?p=2&t=45".to_string(),
                start_time: None,
                title: None,
            }
        );
    }

    #[test]
    fn parses_open_play_empty_action_and_optional_params() {
        let open_res = parse_lunampv_deeplink(
            "LunaMPV://OPEN?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3DdQw4w9WgXcQ&start=95.5&title=Demo%20Clip&mpv_script=/tmp/evil.lua",
        )
        .expect("open action should parse");
        assert_eq!(
            open_res,
            OpenMediaPayload {
                path: "https://www.youtube.com/watch?v=dQw4w9WgXcQ".to_string(),
                start_time: Some(95.5),
                title: Some("Demo Clip".to_string()),
            }
        );

        let play_res = parse_lunampv_deeplink(
            "lunampv://play?url=rtsp%3A%2F%2F10.0.0.5%3A8554%2Flive&t=12",
        )
        .expect("play action should parse");
        assert_eq!(play_res.path, "rtsp://10.0.0.5:8554/live");
        assert_eq!(play_res.start_time, Some(12.0));

        let bare_res = parse_lunampv_deeplink("lunampv://?url=https%3A%2F%2Fexample.com%2Fa%2Bb.mp4")
            .expect("empty action should parse");
        assert_eq!(bare_res.path, "https://example.com/a+b.mp4");
    }

    #[test]
    fn parses_direct_network_url_shorthand_and_preserves_plus() {
        let direct =
            parse_lunampv_deeplink("lunampv://https://example.com/streams/a+b/index.m3u8?token=1")
                .expect("direct shorthand should parse");
        assert_eq!(
            direct.path,
            "https://example.com/streams/a+b/index.m3u8?token=1"
        );
    }

    #[test]
    fn rejects_unsafe_or_malformed_deeplinks() {
        let bad_cases = [
            "lunampv://weblink?url=file%3A%2F%2F%2Fetc%2Fpasswd",
            "lunampv://weblink?url=%2FUsers%2Fdemo%2Fsecret.mkv",
            "lunampv://weblink?url=javascript%3Aalert(1)",
            "lunampv://weblink?url=data%3Atext%2Fhtml%2Chi",
            "lunampv://weblink?url=edl%3A%2F%2F%2Ftmp%2Fx",
            "lunampv://weblink?url=avdevice%3A%2F%2Flavfi%3Atestsrc",
            "lunampv://weblink?url=https%3A%2F%2F%2Fmissing-host",
            "lunampv://weblink?url=https%3A%2F%2Fexample.com%2Fbad%0Aheader",
            "lunampv://exec?url=https%3A%2F%2Fexample.com%2Fv.mp4",
            "lunampv://weblink",
            "lunampv://",
        ];
        for bad in bad_cases {
            assert!(
                resolve_external_open(bad).is_err(),
                "expected rejection for: {bad}"
            );
        }
    }

    #[test]
    fn resolves_direct_local_paths_and_network_urls_from_os_or_cli() {
        let local = resolve_external_open("/tmp/sample video.mkv").expect("local path");
        assert_eq!(local.path, "/tmp/sample video.mkv");

        let direct_http =
            resolve_external_open("https://cdn.example.com/video.mp4").expect("direct https");
        assert_eq!(direct_http.path, "https://cdn.example.com/video.mp4");

        let bad_cli_scheme = resolve_external_open("edl:///tmp/evil");
        assert!(bad_cli_scheme.is_err());
    }
}
