//! Shared pure-Rust stereo audio conditioner normalizing arbitrary host capture rates
//! (44.1 / 48 / 96 / 192 kHz, 1..=8 channels) into 48 kHz stereo signed 16-bit PCM
//! chunks aligned to 20 ms (960 stereo frames = 3840 bytes) for Live Matroska muxing.

/// Canonical live stream audio sample rate (48 kHz).
pub const TARGET_AUDIO_SAMPLE_RATE: u32 = 48_000;

/// Canonical stereo channel count.
pub const TARGET_AUDIO_CHANNELS: u16 = 2;

/// 20 ms chunk at 48 kHz = 960 stereo frames = 3840 bytes of `s16le` PCM.
pub const TARGET_AUDIO_CHUNK_FRAMES: usize = 960;
pub const TARGET_AUDIO_CHUNK_BYTES: usize = TARGET_AUDIO_CHUNK_FRAMES * 4;
pub const TARGET_AUDIO_CHUNK_DURATION_US: u64 = 20_000;

/// Normalized 48 kHz stereo PCM S16LE audio block ready for Matroska muxing.
#[derive(Debug, Clone)]
pub struct PcmAudioChunk {
    pub timestamp_us: u64,
    pub pcm_s16le: Vec<u8>,
}

/// Smooth soft-knee limiter converting `f32` audio samples to signed 16-bit PCM.
/// Linear inside `[-0.92, 0.92]`, smoothly saturates peaks above 0 dBFS, and maps
/// `NaN`/`Infinity` safely to silence.
pub fn soft_limit_f32_to_i16(sample: f32) -> i16 {
    if !sample.is_finite() {
        return 0;
    }
    let abs = sample.abs();
    let shaped = if abs <= 0.92 {
        sample
    } else {
        let sign = sample.signum();
        let over = abs - 0.92;
        sign * (0.92 + 0.08 * (over / 0.08).tanh())
    };
    (shaped.clamp(-1.0, 1.0) * 32767.0).round() as i16
}

/// Downmix 1..=8 channels of a single audio frame into stereo `(left, right)` using standard
/// ITU coefficients so 5.1/7.1 surround endpoints preserve dialogue without clipping.
pub fn downmix_channels_to_stereo(frame: &[f32]) -> (f32, f32) {
    let k = std::f32::consts::FRAC_1_SQRT_2;
    match frame.len() {
        0 => (0.0, 0.0),
        1 => (frame[0], frame[0]),
        2 => (frame[0], frame[1]),
        4 => (k * (frame[0] + frame[2]), k * (frame[1] + frame[3])),
        6 => {
            let c = k * frame[2];
            (
                0.58 * (frame[0] + c + k * frame[4]),
                0.58 * (frame[1] + c + k * frame[5]),
            )
        }
        8 => {
            let c = k * frame[2];
            (
                0.50 * (frame[0] + c + k * frame[4] + k * frame[6]),
                0.50 * (frame[1] + c + k * frame[5] + k * frame[7]),
            )
        }
        _ => {
            let c = 0.5 * frame[2];
            (0.75 * (frame[0] + c), 0.75 * (frame[1] + c))
        }
    }
}

/// Stateful stereo resampler + soft-limiter + 20 ms (3840 B) chunker.
#[derive(Debug, Default)]
pub struct StereoAudioConditioner {
    src_rate: u32,
    phase: f64,
    prev_l: f32,
    prev_r: f32,
    has_prev: bool,
    pending_pcm: Vec<u8>,
    next_chunk_ts_us: Option<u64>,
}

impl StereoAudioConditioner {
    /// Push stereo `f32` frames at `src_rate` and emit complete 20 ms 48 kHz s16le chunks.
    pub fn push_stereo_f32(
        &mut self,
        stereo_frames: &[(f32, f32)],
        src_rate: u32,
        base_timestamp_us: u64,
    ) -> Vec<PcmAudioChunk> {
        let rate = src_rate.clamp(8_000, 192_000);
        if stereo_frames.is_empty() {
            return Vec::new();
        }
        if self.src_rate != rate {
            self.src_rate = rate;
            self.phase = 0.0;
            self.has_prev = false;
            self.pending_pcm.clear();
            self.next_chunk_ts_us = None;
        }

        if rate == TARGET_AUDIO_SAMPLE_RATE {
            self.pending_pcm.reserve(stereo_frames.len() * 4);
            for &(l, r) in stereo_frames {
                self.pending_pcm
                    .extend_from_slice(&soft_limit_f32_to_i16(l).to_le_bytes());
                self.pending_pcm
                    .extend_from_slice(&soft_limit_f32_to_i16(r).to_le_bytes());
            }
            if let Some(&(l, r)) = stereo_frames.last() {
                self.prev_l = l;
                self.prev_r = r;
                self.has_prev = true;
            }
        } else {
            let step = f64::from(rate) / f64::from(TARGET_AUDIO_SAMPLE_RATE);
            let n = stereo_frames.len();
            let est_out = ((n as f64) / step).ceil() as usize + 2;
            self.pending_pcm.reserve(est_out * 4);

            let (first_l, first_r) = stereo_frames[0];
            if !self.has_prev {
                self.prev_l = first_l;
                self.prev_r = first_r;
                self.has_prev = true;
            }

            let sample_at = |idx: isize| -> (f32, f32) {
                if idx < 0 {
                    (self.prev_l, self.prev_r)
                } else {
                    let u = (idx as usize).min(n - 1);
                    stereo_frames[u]
                }
            };

            let limit = n as f64;
            while self.phase < limit {
                let pos = self.phase - 1.0;
                let idx = pos.floor() as isize;
                let frac = (pos - (idx as f64)) as f32;
                let (l0, r0) = sample_at(idx);
                let (l1, r1) = sample_at(idx + 1);
                let (out_l, out_r) = if step >= 1.75 {
                    let (l2, r2) = sample_at(idx + 2);
                    let il = l0 + (l1 - l0) * frac;
                    let ir = r0 + (r1 - r0) * frac;
                    (0.5 * (il + l2), 0.5 * (ir + r2))
                } else {
                    (l0 + (l1 - l0) * frac, r0 + (r1 - r0) * frac)
                };
                self.pending_pcm
                    .extend_from_slice(&soft_limit_f32_to_i16(out_l).to_le_bytes());
                self.pending_pcm
                    .extend_from_slice(&soft_limit_f32_to_i16(out_r).to_le_bytes());
                self.phase += step;
            }
            self.phase -= limit;
            let (last_l, last_r) = stereo_frames[n - 1];
            self.prev_l = last_l;
            self.prev_r = last_r;
        }

        self.drain_complete_chunks(base_timestamp_us)
    }

    /// Push non-interleaved planar `f32` channels (macOS ScreenCaptureKit format).
    pub fn push_planar_f32(
        &mut self,
        planes: &[&[f32]],
        src_rate: u32,
        base_timestamp_us: u64,
    ) -> Vec<PcmAudioChunk> {
        let ch = planes.len().min(8);
        if ch == 0 {
            return Vec::new();
        }
        let frames = planes[..ch].iter().map(|p| p.len()).min().unwrap_or(0);
        if frames == 0 {
            return Vec::new();
        }
        let mut stereo = Vec::with_capacity(frames);
        let mut scratch = [0.0f32; 8];
        for i in 0..frames {
            for (c, plane) in planes[..ch].iter().enumerate() {
                let s = plane[i];
                scratch[c] = if s.is_finite() { s } else { 0.0 };
            }
            stereo.push(downmix_channels_to_stereo(&scratch[..ch]));
        }
        self.push_stereo_f32(&stereo, src_rate, base_timestamp_us)
    }

    /// Push interleaved multi-channel `f32` samples.
    pub fn push_interleaved_f32(
        &mut self,
        samples: &[f32],
        channels: usize,
        src_rate: u32,
        base_timestamp_us: u64,
    ) -> Vec<PcmAudioChunk> {
        let ch = channels.clamp(1, 8);
        let frames = samples.len() / ch;
        if frames == 0 {
            return Vec::new();
        }
        let mut stereo = Vec::with_capacity(frames);
        let mut scratch = [0.0f32; 8];
        for f in 0..frames {
            let base = f * ch;
            for (c, slot) in scratch.iter_mut().enumerate().take(ch) {
                let s = samples[base + c];
                *slot = if s.is_finite() { s } else { 0.0 };
            }
            stereo.push(downmix_channels_to_stereo(&scratch[..ch]));
        }
        self.push_stereo_f32(&stereo, src_rate, base_timestamp_us)
    }

    fn drain_complete_chunks(&mut self, base_timestamp_us: u64) -> Vec<PcmAudioChunk> {
        let chunk_count = self.pending_pcm.len() / TARGET_AUDIO_CHUNK_BYTES;
        if chunk_count == 0 {
            return Vec::new();
        }
        let mut ts = match self.next_chunk_ts_us {
            Some(prev) if base_timestamp_us.abs_diff(prev) <= 150_000 => prev,
            _ => base_timestamp_us,
        };
        let mut out = Vec::with_capacity(chunk_count);
        for i in 0..chunk_count {
            let start = i * TARGET_AUDIO_CHUNK_BYTES;
            let end = start + TARGET_AUDIO_CHUNK_BYTES;
            out.push(PcmAudioChunk {
                timestamp_us: ts,
                pcm_s16le: self.pending_pcm[start..end].to_vec(),
            });
            ts = ts.saturating_add(TARGET_AUDIO_CHUNK_DURATION_US);
        }
        self.next_chunk_ts_us = Some(ts);
        let consumed = chunk_count * TARGET_AUDIO_CHUNK_BYTES;
        self.pending_pcm.drain(..consumed);
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resamples_44100_and_96000_to_48000_20ms_chunks() {
        let mut cond = StereoAudioConditioner::default();
        let mut frames44 = Vec::with_capacity(4410);
        for i in 0..4410 {
            let v = (2.0 * std::f32::consts::PI * 440.0 * (i as f32) / 44_100.0).sin() * 0.5;
            frames44.push((v, -v));
        }
        let chunks = cond.push_stereo_f32(&frames44, 44_100, 10_000);
        assert!((4..=5).contains(&chunks.len()), "got {} chunks", chunks.len());
        for (idx, c) in chunks.iter().enumerate() {
            assert_eq!(c.pcm_s16le.len(), TARGET_AUDIO_CHUNK_BYTES);
            assert_eq!(c.timestamp_us, 10_000 + (idx as u64) * 20_000);
        }

        let mut cond96 = StereoAudioConditioner::default();
        let frames96 = vec![(0.25f32, -0.25f32); 9600];
        let chunks96 = cond96.push_stereo_f32(&frames96, 96_000, 50_000);
        assert_eq!(chunks96.len(), 5);
        assert_eq!(chunks96[0].pcm_s16le.len(), TARGET_AUDIO_CHUNK_BYTES);
        assert_eq!(chunks96[1].timestamp_us, 70_000);
    }

    #[test]
    fn soft_limiter_handles_non_finite_and_peaks() {
        assert_eq!(soft_limit_f32_to_i16(f32::NAN), 0);
        assert_eq!(soft_limit_f32_to_i16(f32::INFINITY), 0);
        assert!(soft_limit_f32_to_i16(2.5) > 30_000);
        assert!(soft_limit_f32_to_i16(-2.5) < -30_000);
        assert_eq!(soft_limit_f32_to_i16(0.5), 16384);
    }
}
