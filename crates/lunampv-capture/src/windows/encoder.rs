//! Windows Media Foundation Hardware H.264 MFT video encoder (NVENC / AMF / QSV)
//! with automatic synchronous local MFT fallback and Annex-B SPS/PPS keyframe normalization.

#![cfg(target_os = "windows")]

use std::collections::VecDeque;

use windows::Win32::Media::MediaFoundation::{
    CODECAPI_AVEncCommonBufferSize, CODECAPI_AVEncCommonMaxBitRate,
    CODECAPI_AVEncCommonMeanBitRate, CODECAPI_AVEncCommonQuality,
    CODECAPI_AVEncCommonQualityVsSpeed, CODECAPI_AVEncCommonRateControlMode,
    CODECAPI_AVEncMPVDefaultBPictureCount, CODECAPI_AVEncMPVGOPSize,
    CODECAPI_AVEncVideoForceKeyFrame, CODECAPI_AVLowLatencyMode, ICodecAPI, IMFActivate,
    IMFMediaEventGenerator, IMFTransform, MEDIA_EVENT_GENERATOR_GET_EVENT_FLAGS,
    METransformHaveOutput, METransformNeedInput, MF_E_NO_EVENTS_AVAILABLE,
    MF_E_TRANSFORM_NEED_MORE_INPUT, MF_E_TRANSFORM_STREAM_CHANGE, MF_EVENT_FLAG_NO_WAIT,
    MF_MT_AVG_BITRATE, MF_MT_FRAME_RATE, MF_MT_FRAME_SIZE, MF_MT_INTERLACE_MODE,
    MF_MT_MAJOR_TYPE, MF_MT_PIXEL_ASPECT_RATIO, MF_MT_SUBTYPE, MF_TRANSFORM_ASYNC,
    MF_TRANSFORM_ASYNC_UNLOCK, MF_VERSION, MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG,
    MFT_ENUM_FLAG_ASYNCMFT, MFT_ENUM_FLAG_HARDWARE, MFT_ENUM_FLAG_LOCALMFT,
    MFT_ENUM_FLAG_SORTANDFILTER, MFT_ENUM_FLAG_SYNCMFT, MFT_FRIENDLY_NAME_Attribute,
    MFT_MESSAGE_COMMAND_FLUSH, MFT_MESSAGE_NOTIFY_BEGIN_STREAMING,
    MFT_MESSAGE_NOTIFY_END_OF_STREAM, MFT_MESSAGE_NOTIFY_START_OF_STREAM, MFT_OUTPUT_DATA_BUFFER,
    MFT_OUTPUT_STREAM_PROVIDES_SAMPLES, MFT_REGISTER_TYPE_INFO, MFCreateMediaType,
    MFCreateMemoryBuffer, MFCreateSample, MFMediaType_Video, MFShutdown, MFStartup, MFTEnumEx,
    MFSampleExtension_CleanPoint, MFVideoFormat_H264, MFVideoFormat_NV12,
    MFVideoInterlace_Progressive, eAVEncCommonRateControlMode_CBR,
    eAVEncCommonRateControlMode_PeakConstrainedVBR,
};
use windows::Win32::System::Com::{
    COINIT_MULTITHREADED, CoInitializeEx, CoTaskMemFree, CoUninitialize,
};
use windows::Win32::System::Variant::VARIANT;
use windows::core::Interface;

use crate::mkv_muxer::parse_annex_b_nalus;
use crate::types::{CaptureError, CaptureResult};

const ANNEX_B_START_CODE: [u8; 4] = [0x00, 0x00, 0x00, 0x01];

#[derive(Debug, Clone)]
pub struct EncodedH264Packet {
    pub timestamp_us: u64,
    pub keyframe: bool,
    pub annex_b: Vec<u8>,
}

/// Real-time Media Foundation H.264 encoder (preferring hardware NVENC / AMF / QSV).
pub struct MediaFoundationH264Encoder {
    width: u32,
    height: u32,
    fps: u16,
    encoder_name: String,
    transform: IMFTransform,
    event_gen: Option<IMFMediaEventGenerator>,
    codec_api: Option<ICodecAPI>,
    mft_provides_samples: bool,
    need_input_credits: u32,
    in_flight: u32,
    frames_submitted: u64,
    submitted_timestamps: VecDeque<u64>,
    pending_keyframe: bool,
    com_initialized: bool,
    cached_sps_pps: Vec<u8>,
    nv12_scratch: Vec<u8>,
}

unsafe impl Send for MediaFoundationH264Encoder {}

impl MediaFoundationH264Encoder {
    pub fn new(width: u32, height: u32, fps: u16, bitrate_kbps: u32) -> CaptureResult<Self> {
        let fps = fps.clamp(15, 60);
        let target_bps = u64::from(bitrate_kbps.clamp(2_000, 30_000)) * 1_000;
        let com_initialized = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).is_ok() };
        unsafe { MFStartup(MF_VERSION, 0) }
            .map_err(|e| CaptureError::Encoder(format!("MFStartup failed: {e}")))?;

        let flag_sets = [
            MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_ASYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER,
            MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_LOCALMFT | MFT_ENUM_FLAG_SORTANDFILTER,
        ];

        let mut last_err = "no Media Foundation H.264 encoder MFT available".to_string();
        for flags in flag_sets {
            match try_open_h264_mft(width, height, fps, target_bps, flags) {
                Ok((friendly, transform, event_gen, codec_api, mft_provides_samples)) => {
                    return Ok(Self {
                        width,
                        height,
                        fps,
                        encoder_name: friendly,
                        transform,
                        event_gen,
                        codec_api,
                        mft_provides_samples,
                        need_input_credits: 0,
                        in_flight: 0,
                        frames_submitted: 0,
                        submitted_timestamps: VecDeque::with_capacity(8),
                        pending_keyframe: true,
                        com_initialized,
                        cached_sps_pps: Vec::new(),
                        nv12_scratch: Vec::new(),
                    });
                }
                Err(err) => {
                    last_err = err;
                }
            }
        }

        unsafe {
            let _ = MFShutdown();
            if com_initialized {
                CoUninitialize();
            }
        }
        Err(CaptureError::Encoder(last_err))
    }

    pub fn encoder_name(&self) -> &str {
        &self.encoder_name
    }

    pub fn encode_nv12(
        &mut self,
        nv12: &[u8],
        timestamp_us: u64,
        force_keyframe: bool,
    ) -> CaptureResult<Vec<EncodedH264Packet>> {
        let gop = u64::from(self.fps) * 2;
        let periodic_key = self.frames_submitted == 0 || self.frames_submitted.is_multiple_of(gop);
        let want_key = force_keyframe || self.pending_keyframe || periodic_key;
        self.pending_keyframe = false;
        self.frames_submitted = self.frames_submitted.wrapping_add(1);

        if want_key
            && let Some(ref api) = self.codec_api
        {
            let force_var = VARIANT::from(1u32);
            unsafe {
                let _ = api.SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &force_var);
            }
        }

        let sample = unsafe { MFCreateSample() }
            .map_err(|e| CaptureError::Encoder(format!("MFCreateSample failed: {e}")))?;
        let buffer = unsafe { MFCreateMemoryBuffer(nv12.len() as u32) }
            .map_err(|e| CaptureError::Encoder(format!("MFCreateMemoryBuffer failed: {e}")))?;
        let mut dst_ptr = std::ptr::null_mut();
        unsafe {
            buffer
                .Lock(&mut dst_ptr, None, None)
                .map_err(|e| CaptureError::Encoder(format!("IMFMediaBuffer::Lock failed: {e}")))?;
            std::ptr::copy_nonoverlapping(nv12.as_ptr(), dst_ptr, nv12.len());
            let _ = buffer.Unlock();
            buffer
                .SetCurrentLength(nv12.len() as u32)
                .map_err(|e| CaptureError::Encoder(format!("SetCurrentLength failed: {e}")))?;
            sample
                .AddBuffer(&buffer)
                .map_err(|e| CaptureError::Encoder(format!("AddBuffer failed: {e}")))?;
            let _ = sample.SetSampleTime((timestamp_us * 10) as i64);
            let dur_100ns = 10_000_000i64 / i64::from(self.fps);
            let _ = sample.SetSampleDuration(dur_100ns);
        }

        if self.event_gen.is_some() {
            let mut packets = Vec::new();
            self.pump_async_until_input_ready(timestamp_us, &mut packets)?;
            unsafe {
                self.transform
                    .ProcessInput(0, &sample, 0)
                    .map_err(|e| CaptureError::Encoder(format!("ProcessInput failed: {e}")))?;
            }
            if self.submitted_timestamps.len() >= 16 {
                self.submitted_timestamps.pop_front();
            }
            self.submitted_timestamps.push_back(timestamp_us);
            self.need_input_credits = self.need_input_credits.saturating_sub(1);
            self.in_flight = self.in_flight.saturating_add(1);
            self.pump_async_after_input(timestamp_us, &mut packets)?;
            Ok(packets)
        } else {
            unsafe {
                self.transform
                    .ProcessInput(0, &sample, 0)
                    .map_err(|e| CaptureError::Encoder(format!("ProcessInput failed: {e}")))?;
            }
            if self.submitted_timestamps.len() >= 16 {
                self.submitted_timestamps.pop_front();
            }
            self.submitted_timestamps.push_back(timestamp_us);
            let mut packets = Vec::new();
            for _ in 0..8 {
                match self.read_one_output(timestamp_us)? {
                    Some(pkt) => packets.push(pkt),
                    None => break,
                }
            }
            Ok(packets)
        }
    }

    pub fn encode_bgra(
        &mut self,
        bgra: &[u8],
        stride: usize,
        timestamp_us: u64,
        force_keyframe: bool,
    ) -> CaptureResult<Vec<EncodedH264Packet>> {
        bgra_to_nv12(
            bgra,
            stride,
            self.width as usize,
            self.height as usize,
            &mut self.nv12_scratch,
        );
        let nv12 = std::mem::take(&mut self.nv12_scratch);
        let res = self.encode_nv12(&nv12, timestamp_us, force_keyframe);
        self.nv12_scratch = nv12;
        res
    }

    fn read_one_output(&mut self, fallback_ts_us: u64) -> CaptureResult<Option<EncodedH264Packet>> {
        let sample_opt = if self.mft_provides_samples {
            None
        } else {
            let sample = unsafe { MFCreateSample() }
                .map_err(|e| CaptureError::Encoder(format!("MFCreateSample failed: {e}")))?;
            let out_info = unsafe { self.transform.GetOutputStreamInfo(0) }
                .map_err(|e| CaptureError::Encoder(format!("GetOutputStreamInfo failed: {e}")))?;
            let alloc_size = out_info.cbSize.max(512 * 1024);
            let buf = unsafe { MFCreateMemoryBuffer(alloc_size) }
                .map_err(|e| CaptureError::Encoder(format!("MFCreateMemoryBuffer failed: {e}")))?;
            unsafe {
                sample
                    .AddBuffer(&buf)
                    .map_err(|e| CaptureError::Encoder(format!("AddBuffer failed: {e}")))?;
            }
            Some(sample)
        };

        let mut out_bufs = [MFT_OUTPUT_DATA_BUFFER {
            dwStreamID: 0,
            pSample: std::mem::ManuallyDrop::new(sample_opt),
            dwStatus: 0,
            pEvents: std::mem::ManuallyDrop::new(None),
        }];
        let mut status = 0u32;
        let res = unsafe { self.transform.ProcessOutput(0, &mut out_bufs, &mut status) };

        let [out_buf] = out_bufs;
        let produced_sample = std::mem::ManuallyDrop::into_inner(out_buf.pSample);
        let _events = std::mem::ManuallyDrop::into_inner(out_buf.pEvents);

        match res {
            Ok(()) => {
                if let Some(sample) = produced_sample {
                    let clean_point = unsafe {
                        sample
                            .GetUINT32(&MFSampleExtension_CleanPoint)
                            .map(|v| v != 0)
                            .unwrap_or(false)
                    };
                    let media_buf = unsafe { sample.ConvertToContiguousBuffer() }.map_err(|e| {
                        CaptureError::Encoder(format!("ConvertToContiguousBuffer failed: {e}"))
                    })?;
                    let mut ptr = std::ptr::null_mut();
                    let mut cur_len = 0u32;
                    unsafe { media_buf.Lock(&mut ptr, None, Some(&raw mut cur_len)) }
                        .map_err(|e| CaptureError::Encoder(format!("Lock failed: {e}")))?;
                    let raw_bitstream = if !ptr.is_null() && cur_len > 0 {
                        unsafe { std::slice::from_raw_parts(ptr, cur_len as usize).to_vec() }
                    } else {
                        Vec::new()
                    };
                    unsafe {
                        let _ = media_buf.Unlock();
                    }
                    if !raw_bitstream.is_empty() {
                        let queued_ts = self.submitted_timestamps.pop_front();
                        let sample_ts = unsafe { sample.GetSampleTime() }
                            .ok()
                            .filter(|&t| t >= 0)
                            .map(|t| (t as u64) / 10);
                        let timestamp_us = sample_ts.or(queued_ts).unwrap_or(fallback_ts_us);
                        let (keyframe, annex_b) = ensure_h264_param_sets(
                            raw_bitstream,
                            &mut self.cached_sps_pps,
                            clean_point,
                        );
                        return Ok(Some(EncodedH264Packet {
                            timestamp_us,
                            keyframe,
                            annex_b,
                        }));
                    }
                }
                Ok(None)
            }
            Err(err) if err.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => Ok(None),
            Err(err) if err.code() == MF_E_TRANSFORM_STREAM_CHANGE => Ok(None),
            Err(err) => Err(CaptureError::Encoder(format!(
                "IMFTransform::ProcessOutput failed: {err}"
            ))),
        }
    }

    fn pump_async_until_input_ready(
        &mut self,
        timestamp_us: u64,
        packets: &mut Vec<EncodedH264Packet>,
    ) -> CaptureResult<()> {
        let Some(event_gen) = self.event_gen.clone() else {
            return Ok(());
        };
        let mut steps = 0u32;
        while self.need_input_credits == 0 && steps < 64 {
            steps += 1;
            let ev = unsafe { event_gen.GetEvent(MEDIA_EVENT_GENERATOR_GET_EVENT_FLAGS(0)) }
                .map_err(|e| CaptureError::Encoder(format!("GetEvent failed: {e}")))?;
            let ev_type = unsafe { ev.GetType() }
                .map_err(|e| CaptureError::Encoder(format!("GetType failed: {e}")))?;
            if ev_type == METransformNeedInput.0 as u32 {
                self.need_input_credits = self.need_input_credits.saturating_add(1);
            } else if ev_type == METransformHaveOutput.0 as u32 {
                self.in_flight = self.in_flight.saturating_sub(1);
                if let Some(pkt) = self.read_one_output(timestamp_us)? {
                    packets.push(pkt);
                }
            }
        }
        Ok(())
    }

    fn pump_async_after_input(
        &mut self,
        timestamp_us: u64,
        packets: &mut Vec<EncodedH264Packet>,
    ) -> CaptureResult<()> {
        let Some(event_gen) = self.event_gen.clone() else {
            return Ok(());
        };
        let mut steps = 0u32;
        while steps < 32 {
            steps += 1;
            let flags = if packets.is_empty() {
                MEDIA_EVENT_GENERATOR_GET_EVENT_FLAGS(0)
            } else {
                MF_EVENT_FLAG_NO_WAIT
            };
            let ev = match unsafe { event_gen.GetEvent(flags) } {
                Ok(ev) => ev,
                Err(err) if err.code() == MF_E_NO_EVENTS_AVAILABLE => break,
                Err(err) => {
                    return Err(CaptureError::Encoder(format!("GetEvent failed: {err}")));
                }
            };
            let ev_type = unsafe { ev.GetType() }
                .map_err(|e| CaptureError::Encoder(format!("GetType failed: {e}")))?;
            if ev_type == METransformHaveOutput.0 as u32 {
                self.in_flight = self.in_flight.saturating_sub(1);
                if let Some(pkt) = self.read_one_output(timestamp_us)? {
                    packets.push(pkt);
                }
            } else if ev_type == METransformNeedInput.0 as u32 {
                self.need_input_credits = self.need_input_credits.saturating_add(1);
                if packets.is_empty() && self.in_flight <= 2 {
                    break;
                }
            }
        }
        Ok(())
    }
}

impl Drop for MediaFoundationH264Encoder {
    fn drop(&mut self) {
        unsafe {
            let _ = self
                .transform
                .ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
            let _ = self.transform.ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
            let _ = MFShutdown();
            if self.com_initialized {
                CoUninitialize();
            }
        }
    }
}

fn ensure_h264_param_sets(
    bitstream: Vec<u8>,
    cached_sps_pps: &mut Vec<u8>,
    clean_point: bool,
) -> (bool, Vec<u8>) {
    let nalus = parse_annex_b_nalus(&bitstream);
    let mut has_sps = false;
    let mut has_pps = false;
    let mut has_idr = false;
    let mut fresh_params = Vec::new();

    for nalu in nalus {
        match nalu[0] & 0x1F {
            7 => {
                has_sps = true;
                fresh_params.extend_from_slice(&ANNEX_B_START_CODE);
                fresh_params.extend_from_slice(nalu);
            }
            8 => {
                has_pps = true;
                fresh_params.extend_from_slice(&ANNEX_B_START_CODE);
                fresh_params.extend_from_slice(nalu);
            }
            5 => {
                has_idr = true;
            }
            _ => {}
        }
    }

    if has_sps && has_pps {
        *cached_sps_pps = fresh_params;
    }

    let is_key = clean_point || has_idr;
    if is_key && !(has_sps && has_pps) && !cached_sps_pps.is_empty() {
        let mut combined = Vec::with_capacity(cached_sps_pps.len() + bitstream.len());
        combined.extend_from_slice(cached_sps_pps);
        combined.extend_from_slice(&bitstream);
        (true, combined)
    } else {
        (is_key, bitstream)
    }
}

type OpenedMft = (
    String,
    IMFTransform,
    Option<IMFMediaEventGenerator>,
    Option<ICodecAPI>,
    bool,
);

fn try_open_h264_mft(
    width: u32,
    height: u32,
    fps: u16,
    target_bps: u64,
    flags: MFT_ENUM_FLAG,
) -> Result<OpenedMft, String> {
    let input_type = MFT_REGISTER_TYPE_INFO {
        guidMajorType: MFMediaType_Video,
        guidSubtype: MFVideoFormat_NV12,
    };
    let output_type = MFT_REGISTER_TYPE_INFO {
        guidMajorType: MFMediaType_Video,
        guidSubtype: MFVideoFormat_H264,
    };
    let mut activates: *mut Option<IMFActivate> = std::ptr::null_mut();
    let mut count = 0u32;
    unsafe {
        MFTEnumEx(
            MFT_CATEGORY_VIDEO_ENCODER,
            flags,
            Some(&raw const input_type),
            Some(&raw const output_type),
            &mut activates,
            &mut count,
        )
    }
    .map_err(|e| format!("MFTEnumEx failed: {e}"))?;

    if count == 0 || activates.is_null() {
        return Err(format!("no H.264 MFT found for flags={}", flags.0));
    }

    let mut candidates = Vec::with_capacity(count as usize);
    unsafe {
        let slice = std::slice::from_raw_parts_mut(activates, count as usize);
        for slot in slice.iter_mut() {
            if let Some(act) = slot.take() {
                candidates.push(act);
            }
        }
        CoTaskMemFree(Some(activates.cast()));
    }

    let mut last_err = "failed to configure any H.264 MFT".to_string();
    for act in candidates {
        let friendly = read_mft_friendly_name(&act);
        let transform = match unsafe { act.ActivateObject::<IMFTransform>() } {
            Ok(mft) => mft,
            Err(e) => {
                last_err = format!("ActivateObject({friendly}) failed: {e}");
                continue;
            }
        };

        let mut event_gen = None;
        if let Ok(attrs) = unsafe { transform.GetAttributes() } {
            let is_async = unsafe { attrs.GetUINT32(&MF_TRANSFORM_ASYNC).unwrap_or(0) } != 0;
            if is_async {
                if let Err(e) = unsafe { attrs.SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1) } {
                    last_err = format!("MF_TRANSFORM_ASYNC_UNLOCK({friendly}) failed: {e}");
                    continue;
                }
                match transform.cast::<IMFMediaEventGenerator>() {
                    Ok(ev_gen) => event_gen = Some(ev_gen),
                    Err(e) => {
                        last_err = format!("IMFMediaEventGenerator({friendly}) failed: {e}");
                        continue;
                    }
                }
            }
        }

        match configure_h264_streams(&transform, width, height, fps, target_bps) {
            Ok((codec_api, mft_provides_samples)) => {
                unsafe {
                    let _ = transform.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
                    let _ = transform.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
                }
                return Ok((friendly, transform, event_gen, codec_api, mft_provides_samples));
            }
            Err(e) => {
                last_err = format!("{friendly}: {e}");
            }
        }
    }

    Err(last_err)
}

fn configure_h264_streams(
    transform: &IMFTransform,
    width: u32,
    height: u32,
    fps: u16,
    target_bps: u64,
) -> Result<(Option<ICodecAPI>, bool), String> {
    let codec_api: Option<ICodecAPI> = transform.cast().ok();
    let bps = target_bps.clamp(2_000_000, 30_000_000) as u32;

    if let Some(ref api) = codec_api {
        apply_codec_api(api, fps, bps);
    }

    let frame_size = pack_u32_pair(width, height);
    let frame_rate = pack_u32_pair(u32::from(fps), 1);
    let par = pack_u32_pair(1, 1);

    let out_mt = unsafe { MFCreateMediaType() }.map_err(|e| format!("MFCreateMediaType(out): {e}"))?;
    (|| -> windows::core::Result<()> {
        unsafe {
            out_mt.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
            out_mt.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264)?;
            out_mt.SetUINT32(&MF_MT_AVG_BITRATE, bps)?;
            out_mt.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
            out_mt.SetUINT64(&MF_MT_FRAME_SIZE, frame_size)?;
            out_mt.SetUINT64(&MF_MT_FRAME_RATE, frame_rate)?;
            out_mt.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, par)?;
            transform.SetOutputType(0, &out_mt, 0)?;
        }
        Ok(())
    })()
    .map_err(|e| format!("SetOutputType failed: {e}"))?;

    let in_mt = unsafe { MFCreateMediaType() }.map_err(|e| format!("MFCreateMediaType(in): {e}"))?;
    (|| -> windows::core::Result<()> {
        unsafe {
            in_mt.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
            in_mt.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)?;
            in_mt.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
            in_mt.SetUINT64(&MF_MT_FRAME_SIZE, frame_size)?;
            in_mt.SetUINT64(&MF_MT_FRAME_RATE, frame_rate)?;
            in_mt.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, par)?;
            transform.SetInputType(0, &in_mt, 0)?;
        }
        Ok(())
    })()
    .map_err(|e| format!("SetInputType failed: {e}"))?;

    if let Some(ref api) = codec_api {
        apply_codec_api(api, fps, bps);
    }

    let stream_info = unsafe { transform.GetOutputStreamInfo(0) }
        .map_err(|e| format!("GetOutputStreamInfo failed: {e}"))?;
    let mft_provides_samples =
        (stream_info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32) != 0;
    Ok((codec_api, mft_provides_samples))
}

fn apply_codec_api(api: &ICodecAPI, fps: u16, bps: u32) {
    let low_latency = VARIANT::from(true);
    let zero_b = VARIANT::from(0u32);
    let gop = VARIANT::from(u32::from(fps) * 2);
    let quality = VARIANT::from(84u32);
    let speed = VARIANT::from(0u32);
    let vbr = VARIANT::from(eAVEncCommonRateControlMode_PeakConstrainedVBR.0 as u32);
    let cbr = VARIANT::from(eAVEncCommonRateControlMode_CBR.0 as u32);
    let mean_var = VARIANT::from(bps);
    let max_var = VARIANT::from((u64::from(bps) * 5 / 4).min(36_000_000) as u32);
    let vbv_var = VARIANT::from((bps / 20).clamp(64_000, 1_500_000));

    unsafe {
        let _ = api.SetValue(&CODECAPI_AVLowLatencyMode, &low_latency);
        let _ = api.SetValue(&CODECAPI_AVEncMPVDefaultBPictureCount, &zero_b);
        let _ = api.SetValue(&CODECAPI_AVEncMPVGOPSize, &gop);
        let _ = api.SetValue(&CODECAPI_AVEncCommonQuality, &quality);
        let _ = api.SetValue(&CODECAPI_AVEncCommonQualityVsSpeed, &speed);
        if api.SetValue(&CODECAPI_AVEncCommonRateControlMode, &vbr).is_err() {
            let _ = api.SetValue(&CODECAPI_AVEncCommonRateControlMode, &cbr);
        }
        let _ = api.SetValue(&CODECAPI_AVEncCommonMeanBitRate, &mean_var);
        let _ = api.SetValue(&CODECAPI_AVEncCommonMaxBitRate, &max_var);
        let _ = api.SetValue(&CODECAPI_AVEncCommonBufferSize, &vbv_var);
    }
}

fn read_mft_friendly_name(act: &IMFActivate) -> String {
    if let Ok(len) = unsafe { act.GetStringLength(&MFT_FRIENDLY_NAME_Attribute) }
        && len > 0
    {
        let mut buf = vec![0u16; (len as usize) + 1];
        if unsafe { act.GetString(&MFT_FRIENDLY_NAME_Attribute, &mut buf, None) }.is_ok() {
            let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            return String::from_utf16_lossy(&buf[..end]);
        }
    }
    "Media Foundation H.264".to_string()
}

const fn pack_u32_pair(hi: u32, lo: u32) -> u64 {
    ((hi as u64) << 32) | (lo as u64)
}

fn bgra_to_nv12(src: &[u8], stride: usize, width: usize, height: usize, dst: &mut Vec<u8>) {
    let y_len = width * height;
    let uv_len = width * (height / 2);
    dst.resize(y_len + uv_len, 0);
    let (y_plane, uv_plane) = dst.split_at_mut(y_len);

    for row in 0..height {
        let src_row = &src[row * stride..row * stride + width * 4];
        let y_row = &mut y_plane[row * width..(row + 1) * width];
        for col in 0..width {
            let b = i32::from(src_row[col * 4]);
            let g = i32::from(src_row[col * 4 + 1]);
            let r = i32::from(src_row[col * 4 + 2]);
            let y = ((66 * r + 129 * g + 25 * b + 128) >> 8) + 16;
            y_row[col] = y.clamp(16, 235) as u8;
        }
    }

    for row in (0..height).step_by(2) {
        let r0 = &src[row * stride..row * stride + width * 4];
        let r1 = &src[(row + 1).min(height - 1) * stride..(row + 1).min(height - 1) * stride + width * 4];
        let uv_row = &mut uv_plane[(row / 2) * width..(row / 2 + 1) * width];
        for col in (0..width).step_by(2) {
            let c1 = (col + 1).min(width - 1);
            let b = (i32::from(r0[col * 4]) + i32::from(r0[c1 * 4]) + i32::from(r1[col * 4]) + i32::from(r1[c1 * 4])) >> 2;
            let g = (i32::from(r0[col * 4 + 1]) + i32::from(r0[c1 * 4 + 1]) + i32::from(r1[col * 4 + 1]) + i32::from(r1[c1 * 4 + 1])) >> 2;
            let r = (i32::from(r0[col * 4 + 2]) + i32::from(r0[c1 * 4 + 2]) + i32::from(r1[col * 4 + 2]) + i32::from(r1[c1 * 4 + 2])) >> 2;
            let u = ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128;
            let v = ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128;
            uv_row[col] = u.clamp(16, 240) as u8;
            uv_row[col + 1] = v.clamp(16, 240) as u8;
        }
    }
}
