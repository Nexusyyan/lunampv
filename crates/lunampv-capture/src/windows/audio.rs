//! Windows WASAPI audio capture supporting both Process-Tree Loopback (Win10 2004+/Win11,
//! isolating a single application such as Chrome to avoid voice-call echo) and standard
//! system-wide WASAPI Loopback fallback, normalized to 48 kHz stereo PCM S16LE 20 ms chunks.

#![cfg(target_os = "windows")]

use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use windows::Win32::Media::Audio::{
    AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,
    AUDCLNT_STREAMFLAGS_LOOPBACK, AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
    AUDIOCLIENT_ACTIVATION_PARAMS, AUDIOCLIENT_ACTIVATION_PARAMS_0,
    AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK, AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS,
    ActivateAudioInterfaceAsync, IActivateAudioInterfaceAsyncOperation,
    IActivateAudioInterfaceCompletionHandler, IActivateAudioInterfaceCompletionHandler_Impl,
    IAudioCaptureClient, IAudioClient, IMMDeviceEnumerator, MMDeviceEnumerator,
    PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE, VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
    WAVEFORMATEX, eConsole, eRender,
};
use windows::Win32::System::Com::StructuredStorage::{PROPVARIANT, PROPVARIANT_0, PROPVARIANT_0_0};
use windows::Win32::System::Com::{
    BLOB, CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree,
    CoUninitialize,
};
use windows::Win32::System::Variant::VT_BLOB;
use windows::core::{Interface, implement};

use crate::audio_pcm::{
    PcmAudioChunk, StereoAudioConditioner, TARGET_AUDIO_SAMPLE_RATE, downmix_channels_to_stereo,
};
use crate::types::{CaptureAudioMode, CaptureError, CaptureResult};

const WAVE_FORMAT_PCM: u16 = 1;
const WAVE_FORMAT_IEEE_FLOAT: u16 = 3;
const WAVE_FORMAT_EXTENSIBLE: u16 = 0xFFFE;
const WASAPI_BUFFER_DURATION_HNS: i64 = 1_000_000;

const KSDATAFORMAT_SUBTYPE_PCM_BYTES: [u8; 16] = [
    0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71,
];
const KSDATAFORMAT_SUBTYPE_IEEE_FLOAT_BYTES: [u8; 16] = [
    0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WasapiSampleFormat {
    Float32,
    Pcm16,
    Pcm24,
    Pcm32,
}

fn detect_sample_format(
    format_tag: u16,
    bits_per_sample: u16,
    extensible_subformat: Option<[u8; 16]>,
) -> Option<WasapiSampleFormat> {
    let is_float = match format_tag {
        WAVE_FORMAT_IEEE_FLOAT => true,
        WAVE_FORMAT_PCM => false,
        WAVE_FORMAT_EXTENSIBLE => match extensible_subformat {
            Some(guid) if guid == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT_BYTES => true,
            Some(guid) if guid == KSDATAFORMAT_SUBTYPE_PCM_BYTES => false,
            _ => return None,
        },
        _ => return None,
    };

    if is_float {
        (bits_per_sample == 32).then_some(WasapiSampleFormat::Float32)
    } else {
        match bits_per_sample {
            16 => Some(WasapiSampleFormat::Pcm16),
            24 => Some(WasapiSampleFormat::Pcm24),
            32 => Some(WasapiSampleFormat::Pcm32),
            _ => None,
        }
    }
}

fn decode_buffer_to_stereo_f32(
    raw: &[u8],
    frames: usize,
    channels: usize,
    sample_format: WasapiSampleFormat,
    is_silent: bool,
) -> Vec<(f32, f32)> {
    if frames == 0 {
        return Vec::new();
    }
    if is_silent {
        return vec![(0.0, 0.0); frames];
    }

    let ch = channels.clamp(1, 8);
    let bytes_per_sample = match sample_format {
        WasapiSampleFormat::Pcm16 => 2usize,
        WasapiSampleFormat::Pcm24 => 3usize,
        WasapiSampleFormat::Float32 | WasapiSampleFormat::Pcm32 => 4usize,
    };
    let stride = channels.max(1) * bytes_per_sample;
    let avail_frames = (raw.len() / stride).min(frames);
    let mut out = Vec::with_capacity(avail_frames);
    let mut scratch = [0.0f32; 8];

    for f in 0..avail_frames {
        let base = f * stride;
        for (c, slot) in scratch.iter_mut().enumerate().take(ch) {
            let off = base + c * bytes_per_sample;
            let s = match sample_format {
                WasapiSampleFormat::Float32 => {
                    let v =
                        f32::from_le_bytes([raw[off], raw[off + 1], raw[off + 2], raw[off + 3]]);
                    if v.is_finite() { v } else { 0.0 }
                }
                WasapiSampleFormat::Pcm16 => {
                    let v = i16::from_le_bytes([raw[off], raw[off + 1]]);
                    f32::from(v) / 32768.0
                }
                WasapiSampleFormat::Pcm24 => {
                    let raw24 = i32::from(raw[off])
                        | (i32::from(raw[off + 1]) << 8)
                        | (i32::from(raw[off + 2]) << 16);
                    let signed = (raw24 << 8) >> 8;
                    (signed as f32) / 8_388_608.0
                }
                WasapiSampleFormat::Pcm32 => {
                    let v =
                        i32::from_le_bytes([raw[off], raw[off + 1], raw[off + 2], raw[off + 3]]);
                    (v as f32) / 2_147_483_648.0
                }
            };
            *slot = s;
        }
        out.push(downmix_channels_to_stereo(&scratch[..ch]));
    }
    out
}

#[implement(IActivateAudioInterfaceCompletionHandler)]
struct ProcessLoopbackHandler {
    done: Arc<(Mutex<bool>, Condvar)>,
}

impl IActivateAudioInterfaceCompletionHandler_Impl for ProcessLoopbackHandler_Impl {
    fn ActivateCompleted(
        &self,
        _activateoperation: windows::core::Ref<'_, IActivateAudioInterfaceAsyncOperation>,
    ) -> windows::core::Result<()> {
        let (lock, cvar) = &*self.done;
        if let Ok(mut ready) = lock.lock() {
            *ready = true;
            cvar.notify_all();
        }
        Ok(())
    }
}

/// Active WASAPI loopback audio capturer (either per-process tree or system-wide).
pub struct WasapiLiveAudio {
    audio_client: IAudioClient,
    capture_client: IAudioCaptureClient,
    sample_rate: u32,
    channels: u16,
    sample_format: WasapiSampleFormat,
    conditioner: StereoAudioConditioner,
    started_at: Instant,
    com_initialized: bool,
    active_mode: CaptureAudioMode,
}

unsafe impl Send for WasapiLiveAudio {}

impl WasapiLiveAudio {
    /// Start audio capture honoring `requested_mode`. When `CaptureAudioMode::Process` is
    /// requested with a non-zero `target_pid`, attempts Windows Process-Tree Loopback first
    /// and automatically falls back to system loopback if unavailable.
    pub fn start(
        requested_mode: CaptureAudioMode,
        target_pid: u32,
        started_at: Instant,
    ) -> CaptureResult<Option<Self>> {
        match requested_mode {
            CaptureAudioMode::None => Ok(None),
            CaptureAudioMode::Process if target_pid > 0 => {
                match Self::start_process_loopback(target_pid, started_at) {
                    Ok(cap) => Ok(Some(cap)),
                    Err(err) => {
                        tracing::warn!(
                            pid = target_pid,
                            error = %err,
                            "WASAPI process loopback unavailable; falling back to system loopback"
                        );
                        Ok(Some(Self::start_system_loopback(started_at)?))
                    }
                }
            }
            CaptureAudioMode::Process | CaptureAudioMode::System => {
                Ok(Some(Self::start_system_loopback(started_at)?))
            }
        }
    }

    pub fn active_mode(&self) -> CaptureAudioMode {
        self.active_mode
    }

    fn start_process_loopback(target_pid: u32, started_at: Instant) -> CaptureResult<Self> {
        let com_initialized = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).is_ok() };

        let mut activation_params = AUDIOCLIENT_ACTIVATION_PARAMS {
            ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
            Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
                ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                    TargetProcessId: target_pid,
                    ProcessLoopbackMode: PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
                },
            },
        };

        let mut propvariant = PROPVARIANT::default();
        let inner = PROPVARIANT_0_0 {
            vt: VT_BLOB,
            wReserved1: 0,
            wReserved2: 0,
            wReserved3: 0,
            Anonymous: windows::Win32::System::Com::StructuredStorage::PROPVARIANT_0_0_0 {
                blob: BLOB {
                    cbSize: std::mem::size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
                    pBlobData: (&raw mut activation_params).cast::<u8>(),
                },
            },
        };
        propvariant.Anonymous = PROPVARIANT_0 {
            Anonymous: std::mem::ManuallyDrop::new(inner),
        };

        let done = Arc::new((Mutex::new(false), Condvar::new()));
        let handler: IActivateAudioInterfaceCompletionHandler =
            ProcessLoopbackHandler {
                done: Arc::clone(&done),
            }
            .into();

        let op_res = unsafe {
            ActivateAudioInterfaceAsync(
                VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
                &IAudioClient::IID,
                Some(&raw const propvariant),
                &handler,
            )
        };
        // Avoid PROPVARIANT Drop freeing stack-allocated `activation_params`!
        std::mem::forget(propvariant);

        let op = match op_res {
            Ok(op) => op,
            Err(err) => {
                if com_initialized {
                    unsafe { CoUninitialize() };
                }
                return Err(CaptureError::Audio(format!(
                    "ActivateAudioInterfaceAsync(PROCESS_LOOPBACK) failed: {err}"
                )));
            }
        };

        let (lock, cvar) = &*done;
        let completed = lock
            .lock()
            .ok()
            .and_then(|guard| {
                cvar.wait_timeout_while(guard, Duration::from_secs(3), |ready| !*ready)
                    .ok()
                    .map(|(g, _)| *g)
            })
            .unwrap_or(false);
        if !completed {
            if com_initialized {
                unsafe { CoUninitialize() };
            }
            return Err(CaptureError::Audio(
                "timed out waiting for WASAPI process loopback activation".to_string(),
            ));
        }

        let mut activate_hr = windows::core::HRESULT(0);
        let mut activated_iface = None;
        if let Err(err) =
            unsafe { op.GetActivateResult(&mut activate_hr, &mut activated_iface) }
        {
            if com_initialized {
                unsafe { CoUninitialize() };
            }
            return Err(CaptureError::Audio(format!(
                "GetActivateResult failed: {err}"
            )));
        }
        if activate_hr.is_err() {
            if com_initialized {
                unsafe { CoUninitialize() };
            }
            return Err(CaptureError::Audio(format!(
                "process loopback activation returned HRESULT {activate_hr:?}"
            )));
        }

        let audio_client: IAudioClient = match activated_iface.and_then(|u| u.cast().ok()) {
            Some(client) => client,
            None => {
                if com_initialized {
                    unsafe { CoUninitialize() };
                }
                return Err(CaptureError::Audio(
                    "activated interface did not expose IAudioClient".to_string(),
                ));
            }
        };

        let desired_fmt = WAVEFORMATEX {
            wFormatTag: WAVE_FORMAT_IEEE_FLOAT,
            nChannels: 2,
            nSamplesPerSec: TARGET_AUDIO_SAMPLE_RATE,
            nAvgBytesPerSec: TARGET_AUDIO_SAMPLE_RATE * 8,
            nBlockAlign: 8,
            wBitsPerSample: 32,
            cbSize: 0,
        };
        let stream_flags = AUDCLNT_STREAMFLAGS_LOOPBACK
            | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
            | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;

        let init_res = unsafe {
            audio_client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                stream_flags,
                WASAPI_BUFFER_DURATION_HNS,
                0,
                &raw const desired_fmt,
                None,
            )
        };
        if let Err(err) = init_res {
            if com_initialized {
                unsafe { CoUninitialize() };
            }
            return Err(CaptureError::Audio(format!(
                "IAudioClient::Initialize(process loopback) failed: {err}"
            )));
        }

        let capture_client: IAudioCaptureClient = match unsafe { audio_client.GetService() } {
            Ok(c) => c,
            Err(err) => {
                if com_initialized {
                    unsafe { CoUninitialize() };
                }
                return Err(CaptureError::Audio(format!(
                    "GetService(IAudioCaptureClient) failed: {err}"
                )));
            }
        };

        if let Err(err) = unsafe { audio_client.Start() } {
            if com_initialized {
                unsafe { CoUninitialize() };
            }
            return Err(CaptureError::Audio(format!(
                "IAudioClient::Start(process loopback) failed: {err}"
            )));
        }

        tracing::info!(
            pid = target_pid,
            "WASAPI process-tree loopback started (48000 Hz stereo float32)"
        );

        Ok(Self {
            audio_client,
            capture_client,
            sample_rate: TARGET_AUDIO_SAMPLE_RATE,
            channels: 2,
            sample_format: WasapiSampleFormat::Float32,
            conditioner: StereoAudioConditioner::default(),
            started_at,
            com_initialized,
            active_mode: CaptureAudioMode::Process,
        })
    }

    fn start_system_loopback(started_at: Instant) -> CaptureResult<Self> {
        let com_initialized = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).is_ok() };
        let enumerator: IMMDeviceEnumerator =
            unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }.map_err(|e| {
                CaptureError::Audio(format!("CoCreateInstance(MMDeviceEnumerator) failed: {e}"))
            })?;
        let device = unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eConsole) }
            .map_err(|e| CaptureError::Audio(format!("GetDefaultAudioEndpoint failed: {e}")))?;
        let audio_client: IAudioClient = unsafe { device.Activate(CLSCTX_ALL, None) }
            .map_err(|e| CaptureError::Audio(format!("IMMDevice::Activate failed: {e}")))?;

        let mix_fmt_ptr = unsafe { audio_client.GetMixFormat() }
            .map_err(|e| CaptureError::Audio(format!("GetMixFormat failed: {e}")))?;
        let mix_fmt: WAVEFORMATEX = unsafe { *mix_fmt_ptr };

        let format_tag = mix_fmt.wFormatTag;
        let sample_rate = mix_fmt.nSamplesPerSec.clamp(8_000, 192_000);
        let channels = mix_fmt.nChannels.max(1);
        let bits_per_sample = mix_fmt.wBitsPerSample;
        let cb_size = mix_fmt.cbSize;

        let extensible_subformat = if format_tag == WAVE_FORMAT_EXTENSIBLE && cb_size >= 22 {
            let raw = unsafe { std::slice::from_raw_parts(mix_fmt_ptr.cast::<u8>(), 40) };
            let mut guid = [0u8; 16];
            guid.copy_from_slice(&raw[24..40]);
            Some(guid)
        } else {
            None
        };

        let sample_format = match detect_sample_format(format_tag, bits_per_sample, extensible_subformat) {
            Some(fmt) => fmt,
            None => {
                unsafe { CoTaskMemFree(Some(mix_fmt_ptr.cast())) };
                return Err(CaptureError::Audio(format!(
                    "unsupported WASAPI mix format tag={format_tag:#06x} bits={bits_per_sample}"
                )));
            }
        };

        let mut init_res = unsafe {
            audio_client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_LOOPBACK,
                WASAPI_BUFFER_DURATION_HNS,
                0,
                mix_fmt_ptr,
                None,
            )
        };
        if init_res.is_err() {
            init_res = unsafe {
                audio_client.Initialize(
                    AUDCLNT_SHAREMODE_SHARED,
                    AUDCLNT_STREAMFLAGS_LOOPBACK,
                    0,
                    0,
                    mix_fmt_ptr,
                    None,
                )
            };
        }
        unsafe { CoTaskMemFree(Some(mix_fmt_ptr.cast())) };
        init_res.map_err(|e| {
            CaptureError::Audio(format!("IAudioClient::Initialize(system loopback) failed: {e}"))
        })?;

        let capture_client: IAudioCaptureClient = unsafe { audio_client.GetService() }
            .map_err(|e| CaptureError::Audio(format!("GetService failed: {e}")))?;
        unsafe { audio_client.Start() }
            .map_err(|e| CaptureError::Audio(format!("IAudioClient::Start failed: {e}")))?;

        tracing::info!(
            sample_rate,
            channels,
            ?sample_format,
            "WASAPI system loopback started"
        );

        Ok(Self {
            audio_client,
            capture_client,
            sample_rate,
            channels,
            sample_format,
            conditioner: StereoAudioConditioner::default(),
            started_at,
            com_initialized,
            active_mode: CaptureAudioMode::System,
        })
    }

    pub fn drain_chunks(&mut self) -> CaptureResult<Vec<PcmAudioChunk>> {
        let mut out = Vec::new();
        loop {
            let packet_frames = unsafe { self.capture_client.GetNextPacketSize() }
                .map_err(|e| CaptureError::Audio(format!("GetNextPacketSize failed: {e}")))?;
            if packet_frames == 0 {
                break;
            }
            let mut data_ptr: *mut u8 = std::ptr::null_mut();
            let mut num_frames: u32 = 0;
            let mut flags: u32 = 0;
            unsafe {
                self.capture_client
                    .GetBuffer(&mut data_ptr, &mut num_frames, &mut flags, None, None)
            }
            .map_err(|e| CaptureError::Audio(format!("GetBuffer failed: {e}")))?;

            let frames = num_frames as usize;
            let ch = usize::from(self.channels);
            let is_silent =
                (flags & (AUDCLNT_BUFFERFLAGS_SILENT.0 as u32)) != 0 || data_ptr.is_null();
            let bytes_per_sample = match self.sample_format {
                WasapiSampleFormat::Pcm16 => 2usize,
                WasapiSampleFormat::Pcm24 => 3usize,
                WasapiSampleFormat::Float32 | WasapiSampleFormat::Pcm32 => 4usize,
            };
            let raw_len = frames.saturating_mul(ch).saturating_mul(bytes_per_sample);
            let stereo = if is_silent {
                decode_buffer_to_stereo_f32(&[], frames, ch, self.sample_format, true)
            } else {
                let raw = unsafe { std::slice::from_raw_parts(data_ptr, raw_len) };
                decode_buffer_to_stereo_f32(raw, frames, ch, self.sample_format, false)
            };

            unsafe {
                let _ = self.capture_client.ReleaseBuffer(num_frames);
            }

            let timestamp_us = self.started_at.elapsed().as_micros() as u64;
            out.extend(
                self.conditioner
                    .push_stereo_f32(&stereo, self.sample_rate, timestamp_us),
            );
        }
        Ok(out)
    }
}

impl Drop for WasapiLiveAudio {
    fn drop(&mut self) {
        unsafe {
            let _ = self.audio_client.Stop();
            if self.com_initialized {
                CoUninitialize();
            }
        }
    }
}
