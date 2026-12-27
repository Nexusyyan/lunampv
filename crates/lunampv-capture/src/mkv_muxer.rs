//! Pure-Rust zero-dependency Live Matroska (EBML `.mkv`) streaming muxer.
//!
//! Produces a standards-compliant infinite-Segment Matroska stream carrying:
//! - Track 1: H.264 (`V_MPEG4/ISO/AVC`) with `AVCDecoderConfigurationRecord` in `CodecPrivate`
//!   and 4-byte length-prefixed AVCC NAL units in `SimpleBlock`s.
//! - Track 2 (optional): Uncompressed 48 kHz 16-bit stereo PCM (`A_PCM/INT/LIT`).
//!
//! Each IDR keyframe opens a fresh unknown-size `Cluster` so late-joining HTTP viewers can
//! start playback cleanly on the very next keyframe after receiving the cached stream header.

use crate::audio_pcm::{TARGET_AUDIO_CHANNELS, TARGET_AUDIO_SAMPLE_RATE};

const EBML_UNKNOWN_SIZE_8: [u8; 8] = [0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF];

// Matroska / EBML element IDs (raw big-endian bytes as written on the wire).
const ID_EBML: &[u8] = &[0x1A, 0x45, 0xDF, 0xA3];
const ID_EBML_VERSION: &[u8] = &[0x42, 0x86];
const ID_EBML_READ_VERSION: &[u8] = &[0x42, 0xF7];
const ID_EBML_MAX_ID_LENGTH: &[u8] = &[0x42, 0xF2];
const ID_EBML_MAX_SIZE_LENGTH: &[u8] = &[0x42, 0xF3];
const ID_DOC_TYPE: &[u8] = &[0x42, 0x82];
const ID_DOC_TYPE_VERSION: &[u8] = &[0x42, 0x87];
const ID_DOC_TYPE_READ_VERSION: &[u8] = &[0x42, 0x85];

const ID_SEGMENT: &[u8] = &[0x18, 0x53, 0x80, 0x67];
const ID_INFO: &[u8] = &[0x15, 0x49, 0xA9, 0x66];
const ID_TIMESTAMP_SCALE: &[u8] = &[0x2A, 0xD7, 0xB1];
const ID_MUXING_APP: &[u8] = &[0x4D, 0x80];
const ID_WRITING_APP: &[u8] = &[0x57, 0x41];

const ID_TRACKS: &[u8] = &[0x16, 0x54, 0xAE, 0x6B];
const ID_TRACK_ENTRY: &[u8] = &[0xAE];
const ID_TRACK_NUMBER: &[u8] = &[0xD7];
const ID_TRACK_UID: &[u8] = &[0x73, 0xC5];
const ID_TRACK_TYPE: &[u8] = &[0x83];
const ID_FLAG_LACING: &[u8] = &[0x9C];
const ID_DEFAULT_DURATION: &[u8] = &[0x23, 0xE3, 0x83];
const ID_CODEC_ID: &[u8] = &[0x86];
const ID_CODEC_PRIVATE: &[u8] = &[0x63, 0xA2];

const ID_VIDEO: &[u8] = &[0xE0];
const ID_PIXEL_WIDTH: &[u8] = &[0xB0];
const ID_PIXEL_HEIGHT: &[u8] = &[0xBA];

const ID_AUDIO: &[u8] = &[0xE1];
const ID_SAMPLING_FREQUENCY: &[u8] = &[0xB5];
const ID_CHANNELS: &[u8] = &[0x9F];
const ID_BIT_DEPTH: &[u8] = &[0x62, 0x64];

const ID_CLUSTER: &[u8] = &[0x1F, 0x43, 0xB6, 0x75];
const ID_CLUSTER_TIMESTAMP: &[u8] = &[0xE7];
const ID_SIMPLE_BLOCK: &[u8] = &[0xA3];

const TRACK_VIDEO: u8 = 1;
const TRACK_AUDIO: u8 = 2;

/// Maximum relative timestamp span inside one Cluster (ms) before forcing a new Cluster.
const MAX_CLUSTER_SPAN_MS: i64 = 15_000;

/// Single wire-ready chunk emitted by [`LiveMkvMuxer`].
#[derive(Debug, Clone)]
pub struct MkvChunk {
    /// True when `bytes` begins with a fresh Matroska `Cluster` starting on a video IDR keyframe.
    pub starts_keyframe_cluster: bool,
    pub bytes: Vec<u8>,
}

/// Encode an EBML variable-size data length (`VINT`).
pub fn write_vint_size(out: &mut Vec<u8>, value: u64) {
    if value < (1 << 7) - 1 {
        out.push(0x80 | (value as u8));
    } else if value < (1 << 14) - 1 {
        let v = 0x4000u16 | (value as u16);
        out.extend_from_slice(&v.to_be_bytes());
    } else if value < (1 << 21) - 1 {
        let v = 0x0020_0000u32 | (value as u32);
        out.extend_from_slice(&v.to_be_bytes()[1..]);
    } else if value < (1 << 28) - 1 {
        let v = 0x1000_0000u32 | (value as u32);
        out.extend_from_slice(&v.to_be_bytes());
    } else {
        let v = 0x0100_0000_0000_0000u64 | (value & 0x00FF_FFFF_FFFF_FFFF);
        out.extend_from_slice(&v.to_be_bytes());
    }
}

fn write_element(out: &mut Vec<u8>, id: &[u8], payload: &[u8]) {
    out.extend_from_slice(id);
    write_vint_size(out, payload.len() as u64);
    out.extend_from_slice(payload);
}

fn write_uint(out: &mut Vec<u8>, id: &[u8], value: u64) {
    let bytes = value.to_be_bytes();
    let first_non_zero = bytes.iter().position(|&b| b != 0).unwrap_or(7);
    write_element(out, id, &bytes[first_non_zero..]);
}

fn write_f64(out: &mut Vec<u8>, id: &[u8], value: f64) {
    write_element(out, id, &value.to_be_bytes());
}

fn write_str(out: &mut Vec<u8>, id: &[u8], value: &str) {
    write_element(out, id, value.as_bytes());
}

/// Split an Annex-B H.264 byte stream into individual raw NAL units (without start codes).
pub fn parse_annex_b_nalus(data: &[u8]) -> Vec<&[u8]> {
    let mut positions: Vec<(usize, usize)> = Vec::new();
    let mut i = 0usize;
    let len = data.len();
    while i + 3 <= len {
        if data[i] == 0 && data[i + 1] == 0 {
            if data[i + 2] == 1 {
                positions.push((i, i + 3));
                i += 3;
                continue;
            }
            if i + 4 <= len && data[i + 2] == 0 && data[i + 3] == 1 {
                positions.push((i, i + 4));
                i += 4;
                continue;
            }
        }
        i += 1;
    }

    let mut nalus = Vec::with_capacity(positions.len());
    for idx in 0..positions.len() {
        let start = positions[idx].1;
        let end = if idx + 1 < positions.len() {
            positions[idx + 1].0
        } else {
            len
        };
        if start < end {
            nalus.push(&data[start..end]);
        }
    }
    nalus
}

/// Build an ISO/IEC 14496-15 `AVCDecoderConfigurationRecord` (`avcC`) from raw H.264 SPS & PPS NALUs.
pub fn build_avcc_record(sps: &[u8], pps: &[u8]) -> Option<Vec<u8>> {
    if sps.len() < 4 || pps.is_empty() || sps.len() > u16::MAX as usize || pps.len() > u16::MAX as usize {
        return None;
    }
    let mut out = Vec::with_capacity(11 + sps.len() + pps.len());
    out.push(0x01); // configurationVersion
    out.push(sps[1]); // AVCProfileIndication
    out.push(sps[2]); // profile_compatibility
    out.push(sps[3]); // AVCLevelIndication
    out.push(0xFF); // 6 reserved bits (1) + lengthSizeMinusOne (3 => 4-byte lengths)
    out.push(0xE1); // 3 reserved bits (1) + numOfSequenceParameterSets (1)
    out.extend_from_slice(&(sps.len() as u16).to_be_bytes());
    out.extend_from_slice(sps);
    out.push(0x01); // numOfPictureParameterSets (1)
    out.extend_from_slice(&(pps.len() as u16).to_be_bytes());
    out.extend_from_slice(pps);
    Some(out)
}

/// Build the initial EBML + unknown-size Segment + Info + Tracks header bytes for Live Matroska.
pub fn build_live_mkv_header(
    width: u32,
    height: u32,
    fps: u16,
    avcc: &[u8],
    include_audio: bool,
) -> Vec<u8> {
    let mut out = Vec::with_capacity(512 + avcc.len());

    // 1. EBML Header
    let mut ebml = Vec::with_capacity(64);
    write_uint(&mut ebml, ID_EBML_VERSION, 1);
    write_uint(&mut ebml, ID_EBML_READ_VERSION, 1);
    write_uint(&mut ebml, ID_EBML_MAX_ID_LENGTH, 4);
    write_uint(&mut ebml, ID_EBML_MAX_SIZE_LENGTH, 8);
    write_str(&mut ebml, ID_DOC_TYPE, "matroska");
    write_uint(&mut ebml, ID_DOC_TYPE_VERSION, 4);
    write_uint(&mut ebml, ID_DOC_TYPE_READ_VERSION, 2);
    write_element(&mut out, ID_EBML, &ebml);

    // 2. Segment (unknown/infinite size for live streaming)
    out.extend_from_slice(ID_SEGMENT);
    out.extend_from_slice(&EBML_UNKNOWN_SIZE_8);

    // 3. Segment Info (1 ms timestamp ticks)
    let mut info = Vec::with_capacity(64);
    write_uint(&mut info, ID_TIMESTAMP_SCALE, 1_000_000);
    write_str(&mut info, ID_MUXING_APP, "lunampv-capture");
    write_str(&mut info, ID_WRITING_APP, "LunaMPV");
    write_element(&mut out, ID_INFO, &info);

    // 4. Tracks
    let mut tracks = Vec::with_capacity(256 + avcc.len());

    // Track 1: H.264 Video
    let mut video_track = Vec::with_capacity(128 + avcc.len());
    write_uint(&mut video_track, ID_TRACK_NUMBER, u64::from(TRACK_VIDEO));
    write_uint(&mut video_track, ID_TRACK_UID, 1);
    write_uint(&mut video_track, ID_TRACK_TYPE, 1); // video
    write_uint(&mut video_track, ID_FLAG_LACING, 0);
    let safe_fps = u64::from(fps.max(1));
    write_uint(
        &mut video_track,
        ID_DEFAULT_DURATION,
        1_000_000_000 / safe_fps,
    );
    write_str(&mut video_track, ID_CODEC_ID, "V_MPEG4/ISO/AVC");
    write_element(&mut video_track, ID_CODEC_PRIVATE, avcc);

    let mut video_settings = Vec::with_capacity(16);
    write_uint(&mut video_settings, ID_PIXEL_WIDTH, u64::from(width.max(16)));
    write_uint(
        &mut video_settings,
        ID_PIXEL_HEIGHT,
        u64::from(height.max(16)),
    );
    write_element(&mut video_track, ID_VIDEO, &video_settings);
    write_element(&mut tracks, ID_TRACK_ENTRY, &video_track);

    // Track 2: 48 kHz 16-bit Stereo PCM Audio (optional)
    if include_audio {
        let mut audio_track = Vec::with_capacity(96);
        write_uint(&mut audio_track, ID_TRACK_NUMBER, u64::from(TRACK_AUDIO));
        write_uint(&mut audio_track, ID_TRACK_UID, 2);
        write_uint(&mut audio_track, ID_TRACK_TYPE, 2); // audio
        write_uint(&mut audio_track, ID_FLAG_LACING, 0);
        write_str(&mut audio_track, ID_CODEC_ID, "A_PCM/INT/LIT");

        let mut audio_settings = Vec::with_capacity(32);
        write_f64(
            &mut audio_settings,
            ID_SAMPLING_FREQUENCY,
            f64::from(TARGET_AUDIO_SAMPLE_RATE),
        );
        write_uint(
            &mut audio_settings,
            ID_CHANNELS,
            u64::from(TARGET_AUDIO_CHANNELS),
        );
        write_uint(&mut audio_settings, ID_BIT_DEPTH, 16);
        write_element(&mut audio_track, ID_AUDIO, &audio_settings);
        write_element(&mut tracks, ID_TRACK_ENTRY, &audio_track);
    }

    write_element(&mut out, ID_TRACKS, &tracks);
    out
}

fn write_cluster_header(out: &mut Vec<u8>, cluster_ts_ms: u64) {
    out.extend_from_slice(ID_CLUSTER);
    out.extend_from_slice(&EBML_UNKNOWN_SIZE_8);
    write_uint(out, ID_CLUSTER_TIMESTAMP, cluster_ts_ms);
}

fn write_simple_block(
    out: &mut Vec<u8>,
    track_number: u8,
    rel_ts_ms: i16,
    is_keyframe: bool,
    payload: &[u8],
) {
    let block_len = 4u64 + payload.len() as u64;
    out.extend_from_slice(ID_SIMPLE_BLOCK);
    write_vint_size(out, block_len);
    out.push(0x80 | (track_number & 0x7F));
    out.extend_from_slice(&rel_ts_ms.to_be_bytes());
    out.push(if is_keyframe { 0x80 } else { 0x00 });
    out.extend_from_slice(payload);
}

/// Stateful Live Matroska muxer converting Annex-B H.264 frames + 48 kHz stereo PCM chunks
/// into immediately streamable Matroska Clusters and SimpleBlocks.
pub struct LiveMkvMuxer {
    width: u32,
    height: u32,
    fps: u16,
    include_audio: bool,
    sps: Option<Vec<u8>>,
    pps: Option<Vec<u8>>,
    header: Option<Vec<u8>>,
    base_ts_ms: Option<u64>,
    last_video_ts_ms: u64,
    cluster_start_ms: Option<u64>,
}

impl LiveMkvMuxer {
    pub fn new(width: u32, height: u32, fps: u16, include_audio: bool) -> Self {
        Self {
            width,
            height,
            fps: fps.max(1),
            include_audio,
            sps: None,
            pps: None,
            header: None,
            base_ts_ms: None,
            last_video_ts_ms: 0,
            cluster_start_ms: None,
        }
    }

    /// Returns the cached EBML + Segment + Info + Tracks header once SPS & PPS have been observed.
    pub fn header(&self) -> Option<&[u8]> {
        self.header.as_deref()
    }

    /// Mux one encoded Annex-B H.264 frame into a wire-ready Matroska chunk.
    /// Returns `None` until the first IDR frame with SPS + PPS initializes the stream header.
    pub fn push_video_annex_b(
        &mut self,
        timestamp_us: u64,
        encoder_keyframe: bool,
        annex_b: &[u8],
    ) -> Option<MkvChunk> {
        let nalus = parse_annex_b_nalus(annex_b);
        if nalus.is_empty() {
            return None;
        }

        let mut is_idr = encoder_keyframe;
        let mut avcc_payload = Vec::with_capacity(annex_b.len() + 16);

        for nalu in nalus {
            let nal_type = nalu[0] & 0x1F;
            match nal_type {
                7 => {
                    self.sps = Some(nalu.to_vec());
                }
                8 => {
                    self.pps = Some(nalu.to_vec());
                }
                9 => {
                    // Strip Access Unit Delimiter for clean Matroska AVCC blocks.
                }
                5 => {
                    is_idr = true;
                    avcc_payload.extend_from_slice(&(nalu.len() as u32).to_be_bytes());
                    avcc_payload.extend_from_slice(nalu);
                }
                _ => {
                    avcc_payload.extend_from_slice(&(nalu.len() as u32).to_be_bytes());
                    avcc_payload.extend_from_slice(nalu);
                }
            }
        }

        if self.header.is_none()
            && let (Some(sps), Some(pps)) = (&self.sps, &self.pps)
            && let Some(avcc) = build_avcc_record(sps, pps)
        {
            self.header = Some(build_live_mkv_header(
                self.width,
                self.height,
                self.fps,
                &avcc,
                self.include_audio,
            ));
        }

        if self.header.is_none() || avcc_payload.is_empty() {
            return None;
        }

        // Wait until the very first emitted frame is an IDR so decoders always start cleanly.
        if self.cluster_start_ms.is_none() && !is_idr {
            return None;
        }

        let raw_ms = timestamp_us / 1_000;
        let base_ms = *self.base_ts_ms.get_or_insert(raw_ms);
        let mut pts_ms = raw_ms.saturating_sub(base_ms);
        if self.cluster_start_ms.is_some() && pts_ms < self.last_video_ts_ms {
            pts_ms = self.last_video_ts_ms;
        }
        self.last_video_ts_ms = pts_ms;

        let need_new_cluster = match self.cluster_start_ms {
            None => true,
            Some(start) => {
                is_idr
                    || pts_ms < start
                    || (pts_ms - start) as i64 >= MAX_CLUSTER_SPAN_MS
            }
        };

        let mut bytes = Vec::with_capacity(avcc_payload.len() + 36);
        if need_new_cluster {
            self.cluster_start_ms = Some(pts_ms);
            write_cluster_header(&mut bytes, pts_ms);
        }

        let cluster_start = self.cluster_start_ms.unwrap_or(pts_ms);
        let rel = (pts_ms as i64 - cluster_start as i64).clamp(i64::from(i16::MIN), i64::from(i16::MAX)) as i16;
        write_simple_block(&mut bytes, TRACK_VIDEO, rel, is_idr, &avcc_payload);

        Some(MkvChunk {
            starts_keyframe_cluster: need_new_cluster && is_idr,
            bytes,
        })
    }

    /// Mux one 48 kHz stereo signed 16-bit PCM block into a Matroska `SimpleBlock`.
    pub fn push_audio_pcm(&mut self, timestamp_us: u64, pcm_s16le: &[u8]) -> Option<MkvChunk> {
        if !self.include_audio || pcm_s16le.is_empty() {
            return None;
        }
        let cluster_start = self.cluster_start_ms?;
        let base_ms = self.base_ts_ms?;
        let raw_ms = timestamp_us / 1_000;
        let pts_ms = raw_ms.saturating_sub(base_ms);
        let rel = (pts_ms as i64 - cluster_start as i64)
            .clamp(i64::from(i16::MIN), i64::from(i16::MAX)) as i16;

        let mut bytes = Vec::with_capacity(pcm_s16le.len() + 16);
        write_simple_block(&mut bytes, TRACK_AUDIO, rel, true, pcm_s16le);

        Some(MkvChunk {
            starts_keyframe_cluster: false,
            bytes,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_annex_b_3_and_4_byte_start_codes() {
        let mut buf = Vec::new();
        buf.extend_from_slice(&[0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x28]);
        buf.extend_from_slice(&[0x00, 0x00, 0x01, 0x68, 0xEE, 0x3C, 0x80]);
        buf.extend_from_slice(&[0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84]);
        let nalus = parse_annex_b_nalus(&buf);
        assert_eq!(nalus.len(), 3);
        assert_eq!(nalus[0][0] & 0x1F, 7);
        assert_eq!(nalus[1][0] & 0x1F, 8);
        assert_eq!(nalus[2][0] & 0x1F, 5);
    }

    #[test]
    fn builds_valid_avcc_header_and_keyframe_clusters() {
        let mut muxer = LiveMkvMuxer::new(1920, 1080, 60, true);
        assert!(muxer.header().is_none());

        // Non-keyframe before SPS/PPS is dropped safely.
        let p_frame = [0x00, 0x00, 0x00, 0x01, 0x41, 0x9A, 0x01, 0x02];
        assert!(muxer.push_video_annex_b(100_000, false, &p_frame).is_none());

        // First IDR with SPS + PPS creates header and starts Cluster 0.
        let mut idr = Vec::new();
        idr.extend_from_slice(&[0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x2A, 0xAC]);
        idr.extend_from_slice(&[0x00, 0x00, 0x00, 0x01, 0x68, 0xEE, 0x3C, 0x80]);
        idr.extend_from_slice(&[0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21]);

        let c0 = muxer
            .push_video_annex_b(200_000, true, &idr)
            .expect("first IDR cluster");
        assert!(c0.starts_keyframe_cluster);
        assert!(c0.bytes.starts_with(ID_CLUSTER));

        let header = muxer.header().expect("header built");
        assert!(header.starts_with(ID_EBML));
        assert!(header.windows(8).any(|w| w == b"matroska"));
        assert!(header.windows(15).any(|w| w == b"V_MPEG4/ISO/AVC"));
        assert!(header.windows(13).any(|w| w == b"A_PCM/INT/LIT"));

        // Follow-up P-frame stays inside Cluster 0.
        let c1 = muxer
            .push_video_annex_b(216_000, false, &p_frame)
            .expect("P-frame block");
        assert!(!c1.starts_keyframe_cluster);
        assert!(c1.bytes.starts_with(ID_SIMPLE_BLOCK));

        // Audio PCM block emits cleanly on Track 2.
        let a0 = muxer
            .push_audio_pcm(220_000, &[0u8; 3840])
            .expect("audio block");
        assert!(!a0.starts_keyframe_cluster);
        assert!(a0.bytes.starts_with(ID_SIMPLE_BLOCK));
    }
}
