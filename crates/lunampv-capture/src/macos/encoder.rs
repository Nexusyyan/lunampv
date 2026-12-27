//! Direct Apple `VideoToolbox.framework` low-latency H.264 hardware encoder emitting
//! Annex-B NAL units with SPS/PPS prepended on every IDR keyframe.

#![cfg(target_os = "macos")]

use std::ffi::c_void;
use std::ptr::{self, NonNull};
use std::sync::Mutex;

use crate::macos::cv_buffer::OwnedCvPixelBuffer;
use crate::types::{CaptureError, CaptureResult};

const CM_VIDEO_CODEC_H264: u32 = 0x6176_6331; // 'avc1'
const ANNEX_B_START_CODE: [u8; 4] = [0x00, 0x00, 0x00, 0x01];

const K_CF_NUMBER_SINT32_TYPE: isize = 3;
const K_CF_NUMBER_SINT64_TYPE: isize = 4;
const K_CF_NUMBER_FLOAT32_TYPE: isize = 5;
const K_CF_NUMBER_FLOAT64_TYPE: isize = 6;

#[repr(C)]
#[derive(Debug, Clone, Copy)]
struct RawCMTime {
    value: i64,
    timescale: i32,
    flags: u32,
    epoch: i64,
}

impl RawCMTime {
    const INVALID: Self = Self {
        value: 0,
        timescale: 0,
        flags: 0,
        epoch: 0,
    };

    const fn from_us(timestamp_us: u64) -> Self {
        Self {
            value: timestamp_us as i64,
            timescale: 1_000_000,
            flags: 1,
            epoch: 0,
        }
    }

    const fn from_fps_duration(fps: u16) -> Self {
        let denom = if fps == 0 { 60 } else { fps as i32 };
        Self {
            value: 1,
            timescale: denom,
            flags: 1,
            epoch: 0,
        }
    }
}

type VtCompressionOutputCallback = unsafe extern "C" fn(
    output_callback_ref_con: *mut c_void,
    source_frame_ref_con: *mut c_void,
    status: i32,
    info_flags: u32,
    sample_buffer: *mut c_void,
);

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    static kCFBooleanTrue: *const c_void;
    static kCFBooleanFalse: *const c_void;
    static kCFTypeDictionaryKeyCallBacks: c_void;
    static kCFTypeDictionaryValueCallBacks: c_void;
    static kCFTypeArrayCallBacks: c_void;

    fn CFRelease(cf: *const c_void);
    fn CFNumberCreate(
        allocator: *const c_void,
        the_type: isize,
        value_ptr: *const c_void,
    ) -> *const c_void;
    fn CFDictionaryCreate(
        allocator: *const c_void,
        keys: *const *const c_void,
        values: *const *const c_void,
        num_values: isize,
        key_callbacks: *const c_void,
        value_callbacks: *const c_void,
    ) -> *const c_void;
    fn CFDictionaryGetValueIfPresent(
        the_dict: *const c_void,
        key: *const c_void,
        value: *mut *const c_void,
    ) -> u8;
    fn CFArrayCreate(
        allocator: *const c_void,
        values: *const *const c_void,
        num_values: isize,
        callbacks: *const c_void,
    ) -> *const c_void;
    fn CFArrayGetCount(the_array: *const c_void) -> isize;
    fn CFArrayGetValueAtIndex(the_array: *const c_void, idx: isize) -> *const c_void;
}

#[link(name = "CoreMedia", kind = "framework")]
unsafe extern "C" {
    static kCMSampleAttachmentKey_NotSync: *const c_void;

    fn CMSampleBufferGetSampleAttachmentsArray(
        sbuf: *mut c_void,
        create_if_necessary: u8,
    ) -> *const c_void;
    fn CMSampleBufferGetFormatDescription(sbuf: *const c_void) -> *const c_void;
    fn CMSampleBufferGetDataBuffer(sbuf: *mut c_void) -> *mut c_void;
    fn CMBlockBufferGetDataLength(the_buffer: *mut c_void) -> usize;
    fn CMBlockBufferIsRangeContiguous(
        the_buffer: *mut c_void,
        offset: usize,
        length: usize,
    ) -> u8;
    fn CMBlockBufferGetDataPointer(
        the_buffer: *mut c_void,
        offset: usize,
        length_at_offset_out: *mut usize,
        total_length_out: *mut usize,
        data_pointer_out: *mut *mut u8,
    ) -> i32;
    fn CMBlockBufferCopyDataBytes(
        the_source_buffer: *mut c_void,
        offset_to_data: usize,
        data_length: usize,
        destination: *mut c_void,
    ) -> i32;
    fn CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
        video_desc: *const c_void,
        parameter_set_index: usize,
        parameter_set_pointer_out: *mut *const u8,
        parameter_set_size_out: *mut usize,
        parameter_set_count_out: *mut usize,
        nal_unit_header_length_out: *mut i32,
    ) -> i32;
}

#[link(name = "CoreVideo", kind = "framework")]
unsafe extern "C" {
    static kCVImageBufferColorPrimaries_ITU_R_709_2: *const c_void;
    static kCVImageBufferTransferFunction_ITU_R_709_2: *const c_void;
    static kCVImageBufferYCbCrMatrix_ITU_R_709_2: *const c_void;
}

#[link(name = "VideoToolbox", kind = "framework")]
unsafe extern "C" {
    static kVTCompressionPropertyKey_RealTime: *const c_void;
    static kVTCompressionPropertyKey_AllowFrameReordering: *const c_void;
    static kVTCompressionPropertyKey_MaxFrameDelayCount: *const c_void;
    static kVTCompressionPropertyKey_ExpectedFrameRate: *const c_void;
    static kVTCompressionPropertyKey_MaxKeyFrameInterval: *const c_void;
    static kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration: *const c_void;
    static kVTCompressionPropertyKey_AverageBitRate: *const c_void;
    static kVTCompressionPropertyKey_DataRateLimits: *const c_void;
    static kVTCompressionPropertyKey_Quality: *const c_void;
    static kVTCompressionPropertyKey_ColorPrimaries: *const c_void;
    static kVTCompressionPropertyKey_TransferFunction: *const c_void;
    static kVTCompressionPropertyKey_YCbCrMatrix: *const c_void;
    static kVTCompressionPropertyKey_ProfileLevel: *const c_void;
    static kVTProfileLevel_H264_High_AutoLevel: *const c_void;
    static kVTEncodeFrameOptionKey_ForceKeyFrame: *const c_void;
    static kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder: *const c_void;

    fn VTCompressionSessionCreate(
        allocator: *const c_void,
        width: i32,
        height: i32,
        codec_type: u32,
        encoder_specification: *const c_void,
        source_image_buffer_attributes: *const c_void,
        compressed_data_allocator: *const c_void,
        output_callback: Option<VtCompressionOutputCallback>,
        output_callback_ref_con: *mut c_void,
        compression_session_out: *mut *mut c_void,
    ) -> i32;

    fn VTSessionSetProperty(
        session: *mut c_void,
        property_key: *const c_void,
        property_value: *const c_void,
    ) -> i32;

    fn VTCompressionSessionPrepareToEncodeFrames(session: *mut c_void) -> i32;

    fn VTCompressionSessionEncodeFrame(
        session: *mut c_void,
        image_buffer: *mut c_void,
        presentation_time_stamp: RawCMTime,
        duration: RawCMTime,
        frame_properties: *const c_void,
        source_frame_refcon: *mut c_void,
        info_flags_out: *mut u32,
    ) -> i32;

    fn VTCompressionSessionCompleteFrames(
        session: *mut c_void,
        complete_until_presentation_time_stamp: RawCMTime,
    ) -> i32;

    fn VTCompressionSessionInvalidate(session: *mut c_void);
}

/// Encoded Annex-B H.264 video access unit produced by VideoToolbox.
#[derive(Debug, Clone)]
pub struct EncodedH264Packet {
    pub timestamp_us: u64,
    pub keyframe: bool,
    pub annex_b: Vec<u8>,
}

struct FrameTag {
    timestamp_us: u64,
}

struct CallbackState {
    outputs: Mutex<Vec<EncodedH264Packet>>,
    last_error: Mutex<Option<String>>,
}

/// Real-time Apple VideoToolbox H.264 hardware encoder (zero B-frames, 2s GOP).
pub struct VideoToolboxH264Encoder {
    session: NonNull<c_void>,
    callback_state: *mut CallbackState,
    fps: u16,
    pending_keyframe: bool,
}

unsafe impl Send for VideoToolboxH264Encoder {}

impl VideoToolboxH264Encoder {
    pub fn new(width: u32, height: u32, fps: u16, bitrate_kbps: u32) -> CaptureResult<Self> {
        if width < 16 || height < 16 {
            return Err(CaptureError::InvalidConfig(format!(
                "VideoToolbox requires dimensions >= 16x16, got {width}x{height}"
            )));
        }

        let callback_state = Box::into_raw(Box::new(CallbackState {
            outputs: Mutex::new(Vec::new()),
            last_error: Mutex::new(None),
        }));

        let encoder_spec = unsafe {
            let keys = [kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder];
            let vals = [kCFBooleanTrue];
            CFDictionaryCreate(
                ptr::null(),
                keys.as_ptr(),
                vals.as_ptr(),
                1,
                &raw const kCFTypeDictionaryKeyCallBacks,
                &raw const kCFTypeDictionaryValueCallBacks,
            )
        };

        let mut session_raw: *mut c_void = ptr::null_mut();
        let create_status = unsafe {
            VTCompressionSessionCreate(
                ptr::null(),
                width as i32,
                height as i32,
                CM_VIDEO_CODEC_H264,
                encoder_spec,
                ptr::null(),
                ptr::null(),
                Some(vt_output_callback),
                callback_state.cast::<c_void>(),
                &mut session_raw,
            )
        };
        if !encoder_spec.is_null() {
            unsafe { CFRelease(encoder_spec) };
        }
        if create_status != 0 || session_raw.is_null() {
            unsafe { drop(Box::from_raw(callback_state)) };
            return Err(CaptureError::Encoder(format!(
                "VTCompressionSessionCreate(H264 {width}x{height}) failed with OSStatus {create_status}"
            )));
        }

        let session = NonNull::new(session_raw).expect("non-null session");
        let encoder = Self {
            session,
            callback_state,
            fps: fps.clamp(15, 60),
            pending_keyframe: true,
        };

        encoder.configure_properties(bitrate_kbps)?;
        let prep = unsafe { VTCompressionSessionPrepareToEncodeFrames(encoder.session.as_ptr()) };
        if prep != 0 {
            return Err(CaptureError::Encoder(format!(
                "VTCompressionSessionPrepareToEncodeFrames failed with OSStatus {prep}"
            )));
        }
        Ok(encoder)
    }

    fn configure_properties(&self, bitrate_kbps: u32) -> CaptureResult<()> {
        let target_bps = i64::from(bitrate_kbps.clamp(2_000, 30_000)) * 1_000;
        let gop_frames = i32::from(self.fps) * 2;
        unsafe {
            set_vt_prop_checked(
                self.session.as_ptr(),
                kVTCompressionPropertyKey_RealTime,
                kCFBooleanTrue,
                "RealTime",
            )?;
            set_vt_prop_checked(
                self.session.as_ptr(),
                kVTCompressionPropertyKey_AllowFrameReordering,
                kCFBooleanFalse,
                "AllowFrameReordering",
            )?;
            set_vt_prop_i32_optional(
                self.session.as_ptr(),
                kVTCompressionPropertyKey_MaxFrameDelayCount,
                0,
            );
            set_vt_prop_i32_optional(
                self.session.as_ptr(),
                kVTCompressionPropertyKey_ExpectedFrameRate,
                i32::from(self.fps),
            );
            set_vt_prop_i32_optional(
                self.session.as_ptr(),
                kVTCompressionPropertyKey_MaxKeyFrameInterval,
                gop_frames,
            );
            set_vt_prop_f64_optional(
                self.session.as_ptr(),
                kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration,
                2.0,
            );
            let _ = VTSessionSetProperty(
                self.session.as_ptr(),
                kVTCompressionPropertyKey_ColorPrimaries,
                kCVImageBufferColorPrimaries_ITU_R_709_2,
            );
            let _ = VTSessionSetProperty(
                self.session.as_ptr(),
                kVTCompressionPropertyKey_TransferFunction,
                kCVImageBufferTransferFunction_ITU_R_709_2,
            );
            let _ = VTSessionSetProperty(
                self.session.as_ptr(),
                kVTCompressionPropertyKey_YCbCrMatrix,
                kCVImageBufferYCbCrMatrix_ITU_R_709_2,
            );
            let _ = VTSessionSetProperty(
                self.session.as_ptr(),
                kVTCompressionPropertyKey_ProfileLevel,
                kVTProfileLevel_H264_High_AutoLevel,
            );
            set_vt_prop_f32_optional(self.session.as_ptr(), kVTCompressionPropertyKey_Quality, 0.78);

            let num = CFNumberCreate(
                ptr::null(),
                K_CF_NUMBER_SINT64_TYPE,
                (&raw const target_bps).cast::<c_void>(),
            );
            if !num.is_null() {
                let _ = VTSessionSetProperty(
                    self.session.as_ptr(),
                    kVTCompressionPropertyKey_AverageBitRate,
                    num,
                );
                CFRelease(num);
            }

            let bytes_per_quarter_sec = ((target_bps as f64) / 32.0 * 1.25).round().max(65_536.0) as i64;
            let window_sec: f64 = 0.25;
            let bytes_cf = CFNumberCreate(
                ptr::null(),
                K_CF_NUMBER_SINT64_TYPE,
                (&raw const bytes_per_quarter_sec).cast::<c_void>(),
            );
            let secs_cf = CFNumberCreate(
                ptr::null(),
                K_CF_NUMBER_FLOAT64_TYPE,
                (&raw const window_sec).cast::<c_void>(),
            );
            if !bytes_cf.is_null() && !secs_cf.is_null() {
                let vals = [bytes_cf, secs_cf];
                let arr = CFArrayCreate(
                    ptr::null(),
                    vals.as_ptr(),
                    2,
                    &raw const kCFTypeArrayCallBacks,
                );
                if !arr.is_null() {
                    let _ = VTSessionSetProperty(
                        self.session.as_ptr(),
                        kVTCompressionPropertyKey_DataRateLimits,
                        arr,
                    );
                    CFRelease(arr);
                }
            }
            if !bytes_cf.is_null() {
                CFRelease(bytes_cf);
            }
            if !secs_cf.is_null() {
                CFRelease(secs_cf);
            }
        }
        Ok(())
    }

    /// Encode one retained `CVPixelBuffer` synchronously into zero or more Annex-B packets.
    pub fn encode(
        &mut self,
        cv_buf: &OwnedCvPixelBuffer,
        timestamp_us: u64,
        force_keyframe: bool,
    ) -> CaptureResult<Vec<EncodedH264Packet>> {
        let want_key = force_keyframe || self.pending_keyframe;
        self.pending_keyframe = false;

        let frame_props = if want_key {
            unsafe {
                let keys = [kVTEncodeFrameOptionKey_ForceKeyFrame];
                let vals = [kCFBooleanTrue];
                CFDictionaryCreate(
                    ptr::null(),
                    keys.as_ptr(),
                    vals.as_ptr(),
                    1,
                    &raw const kCFTypeDictionaryKeyCallBacks,
                    &raw const kCFTypeDictionaryValueCallBacks,
                )
            }
        } else {
            ptr::null()
        };

        let tag_ptr = Box::into_raw(Box::new(FrameTag { timestamp_us }));
        let pts = RawCMTime::from_us(timestamp_us);
        let duration = RawCMTime::from_fps_duration(self.fps);
        let mut info_flags: u32 = 0;

        let status = unsafe {
            VTCompressionSessionEncodeFrame(
                self.session.as_ptr(),
                cv_buf.as_ptr(),
                pts,
                duration,
                frame_props,
                tag_ptr.cast::<c_void>(),
                &mut info_flags,
            )
        };
        if !frame_props.is_null() {
            unsafe { CFRelease(frame_props) };
        }
        if status != 0 {
            unsafe { drop(Box::from_raw(tag_ptr)) };
            return Err(CaptureError::Encoder(format!(
                "VTCompressionSessionEncodeFrame failed with OSStatus {status}"
            )));
        }

        let complete_status =
            unsafe { VTCompressionSessionCompleteFrames(self.session.as_ptr(), pts) };
        if complete_status != 0 {
            return Err(CaptureError::Encoder(format!(
                "VTCompressionSessionCompleteFrames failed with OSStatus {complete_status}"
            )));
        }

        let state = unsafe { &*self.callback_state };
        if let Ok(mut err_slot) = state.last_error.lock()
            && let Some(msg) = err_slot.take()
        {
            return Err(CaptureError::Encoder(msg));
        }
        let mut guard = state.outputs.lock().map_err(|_| {
            CaptureError::Encoder("VideoToolbox callback mutex poisoned".to_string())
        })?;
        Ok(std::mem::take(&mut *guard))
    }
}

impl Drop for VideoToolboxH264Encoder {
    fn drop(&mut self) {
        unsafe {
            let _ = VTCompressionSessionCompleteFrames(self.session.as_ptr(), RawCMTime::INVALID);
            VTCompressionSessionInvalidate(self.session.as_ptr());
            CFRelease(self.session.as_ptr().cast::<c_void>());
            drop(Box::from_raw(self.callback_state));
        }
    }
}

unsafe fn set_vt_prop_checked(
    session: *mut c_void,
    key: *const c_void,
    val: *const c_void,
    name: &str,
) -> CaptureResult<()> {
    let status = unsafe { VTSessionSetProperty(session, key, val) };
    if status != 0 {
        return Err(CaptureError::Encoder(format!(
            "VTSessionSetProperty({name}) failed with OSStatus {status}"
        )));
    }
    Ok(())
}

unsafe fn set_vt_prop_i32_optional(session: *mut c_void, key: *const c_void, value: i32) {
    let num = unsafe {
        CFNumberCreate(
            ptr::null(),
            K_CF_NUMBER_SINT32_TYPE,
            (&raw const value).cast::<c_void>(),
        )
    };
    if !num.is_null() {
        unsafe {
            let _ = VTSessionSetProperty(session, key, num);
            CFRelease(num);
        }
    }
}

unsafe fn set_vt_prop_f32_optional(session: *mut c_void, key: *const c_void, value: f32) {
    let num = unsafe {
        CFNumberCreate(
            ptr::null(),
            K_CF_NUMBER_FLOAT32_TYPE,
            (&raw const value).cast::<c_void>(),
        )
    };
    if !num.is_null() {
        unsafe {
            let _ = VTSessionSetProperty(session, key, num);
            CFRelease(num);
        }
    }
}

unsafe fn set_vt_prop_f64_optional(session: *mut c_void, key: *const c_void, value: f64) {
    let num = unsafe {
        CFNumberCreate(
            ptr::null(),
            K_CF_NUMBER_FLOAT64_TYPE,
            (&raw const value).cast::<c_void>(),
        )
    };
    if !num.is_null() {
        unsafe {
            let _ = VTSessionSetProperty(session, key, num);
            CFRelease(num);
        }
    }
}

unsafe extern "C" fn vt_output_callback(
    output_callback_ref_con: *mut c_void,
    source_frame_ref_con: *mut c_void,
    status: i32,
    _info_flags: u32,
    sample_buffer: *mut c_void,
) {
    let tag = if !source_frame_ref_con.is_null() {
        Some(unsafe { Box::from_raw(source_frame_ref_con.cast::<FrameTag>()) })
    } else {
        None
    };

    if output_callback_ref_con.is_null() {
        return;
    }
    let state = unsafe { &*output_callback_ref_con.cast::<CallbackState>() };

    if status != 0 {
        if let Ok(mut err_slot) = state.last_error.lock() {
            *err_slot = Some(format!(
                "VideoToolbox encode callback failed with OSStatus {status}"
            ));
        }
        return;
    }
    if sample_buffer.is_null() {
        return;
    }

    match extract_h264_annex_b(sample_buffer) {
        Ok((keyframe, annex_b)) => {
            if annex_b.is_empty() {
                return;
            }
            let timestamp_us = tag.map(|t| t.timestamp_us).unwrap_or(0);
            if let Ok(mut out) = state.outputs.lock() {
                out.push(EncodedH264Packet {
                    timestamp_us,
                    keyframe,
                    annex_b,
                });
            }
        }
        Err(err) => {
            if let Ok(mut err_slot) = state.last_error.lock() {
                *err_slot = Some(err.to_string());
            }
        }
    }
}

fn extract_h264_annex_b(sample_buffer: *mut c_void) -> CaptureResult<(bool, Vec<u8>)> {
    let keyframe = unsafe { is_sample_keyframe(sample_buffer) };
    let fmt_desc = unsafe { CMSampleBufferGetFormatDescription(sample_buffer.cast_const()) };

    let mut out = Vec::with_capacity(4096);
    let mut nal_header_len: usize = 4;

    if !fmt_desc.is_null() {
        nal_header_len = unsafe { append_h264_param_sets_if_keyframe(fmt_desc, keyframe, &mut out) };
    }

    let data_buf = unsafe { CMSampleBufferGetDataBuffer(sample_buffer) };
    if data_buf.is_null() {
        return Ok((keyframe, out));
    }
    let total_len = unsafe { CMBlockBufferGetDataLength(data_buf) };
    if total_len == 0 {
        return Ok((keyframe, out));
    }

    let contiguous = unsafe { CMBlockBufferIsRangeContiguous(data_buf, 0, total_len) } != 0;
    let mut owned_copy = Vec::new();
    let avcc_bytes: &[u8] = if contiguous {
        let mut len_at_offset: usize = 0;
        let mut total_out: usize = 0;
        let mut data_ptr: *mut u8 = ptr::null_mut();
        let res = unsafe {
            CMBlockBufferGetDataPointer(
                data_buf,
                0,
                &mut len_at_offset,
                &mut total_out,
                &mut data_ptr,
            )
        };
        if res != 0 || data_ptr.is_null() || len_at_offset < total_len {
            return Err(CaptureError::Encoder(format!(
                "CMBlockBufferGetDataPointer failed with OSStatus {res}"
            )));
        }
        unsafe { std::slice::from_raw_parts(data_ptr, total_len) }
    } else {
        owned_copy.resize(total_len, 0);
        let res = unsafe {
            CMBlockBufferCopyDataBytes(
                data_buf,
                0,
                total_len,
                owned_copy.as_mut_ptr().cast::<c_void>(),
            )
        };
        if res != 0 {
            return Err(CaptureError::Encoder(format!(
                "CMBlockBufferCopyDataBytes failed with OSStatus {res}"
            )));
        }
        &owned_copy
    };

    let mut offset = 0usize;
    while offset + nal_header_len <= avcc_bytes.len() {
        let nalu_len = match nal_header_len {
            4 => u32::from_be_bytes([
                avcc_bytes[offset],
                avcc_bytes[offset + 1],
                avcc_bytes[offset + 2],
                avcc_bytes[offset + 3],
            ]) as usize,
            2 => u16::from_be_bytes([avcc_bytes[offset], avcc_bytes[offset + 1]]) as usize,
            1 => usize::from(avcc_bytes[offset]),
            _ => break,
        };
        offset += nal_header_len;
        if nalu_len == 0 {
            continue;
        }
        if offset + nalu_len > avcc_bytes.len() {
            return Err(CaptureError::Encoder(format!(
                "truncated AVCC NALU: offset={offset} len={nalu_len} total={}",
                avcc_bytes.len()
            )));
        }
        out.extend_from_slice(&ANNEX_B_START_CODE);
        out.extend_from_slice(&avcc_bytes[offset..offset + nalu_len]);
        offset += nalu_len;
    }

    Ok((keyframe, out))
}

unsafe fn is_sample_keyframe(sample_buffer: *mut c_void) -> bool {
    let attachments = unsafe { CMSampleBufferGetSampleAttachmentsArray(sample_buffer, 0) };
    if attachments.is_null() || unsafe { CFArrayGetCount(attachments) } <= 0 {
        return true;
    }
    let dict = unsafe { CFArrayGetValueAtIndex(attachments, 0) };
    if dict.is_null() {
        return true;
    }
    let mut not_sync_val: *const c_void = ptr::null();
    let present = unsafe {
        CFDictionaryGetValueIfPresent(dict, kCMSampleAttachmentKey_NotSync, &mut not_sync_val)
    } != 0;
    if !present {
        return true;
    }
    not_sync_val == unsafe { kCFBooleanFalse }
}

unsafe fn append_h264_param_sets_if_keyframe(
    fmt_desc: *const c_void,
    keyframe: bool,
    out: &mut Vec<u8>,
) -> usize {
    let mut param_count: usize = 0;
    let mut nal_header_len_i32: i32 = 4;
    let query_status = unsafe {
        CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
            fmt_desc,
            0,
            ptr::null_mut(),
            ptr::null_mut(),
            &mut param_count,
            &mut nal_header_len_i32,
        )
    };
    if query_status != 0 {
        return 4;
    }
    let nal_header_len = match nal_header_len_i32 {
        1 | 2 | 4 => nal_header_len_i32 as usize,
        _ => 4,
    };
    if keyframe {
        for idx in 0..param_count {
            let mut ptr_out: *const u8 = ptr::null();
            let mut size_out: usize = 0;
            let st = unsafe {
                CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                    fmt_desc,
                    idx,
                    &mut ptr_out,
                    &mut size_out,
                    ptr::null_mut(),
                    ptr::null_mut(),
                )
            };
            if st == 0 && !ptr_out.is_null() && size_out > 0 {
                out.extend_from_slice(&ANNEX_B_START_CODE);
                let slice = unsafe { std::slice::from_raw_parts(ptr_out, size_out) };
                out.extend_from_slice(slice);
            }
        }
    }
    nal_header_len
}
