//! Thread-safe RAII wrapper around macOS `CVPixelBufferRef` for zero-copy capture-to-encode handoff.

#![cfg(target_os = "macos")]

use std::ffi::c_void;
use std::ptr::{self, NonNull};

use crate::types::{CaptureError, CaptureResult};

/// FourCC pixel format code for 32-bit BGRA (`'BGRA'`).
pub const CV_PIXEL_FORMAT_32BGRA: u32 = 0x4247_5241;

#[link(name = "CoreVideo", kind = "framework")]
unsafe extern "C" {
    fn CVPixelBufferRetain(texture: *mut c_void) -> *mut c_void;
    fn CVPixelBufferRelease(texture: *mut c_void);
    fn CVPixelBufferCreate(
        allocator: *const c_void,
        width: usize,
        height: usize,
        pixel_format_type: u32,
        pixel_buffer_attributes: *const c_void,
        pixel_buffer_out: *mut *mut c_void,
    ) -> i32;
    fn CVPixelBufferLockBaseAddress(pixel_buffer: *mut c_void, lock_flags: u64) -> i32;
    fn CVPixelBufferUnlockBaseAddress(pixel_buffer: *mut c_void, unlock_flags: u64) -> i32;
    fn CVPixelBufferGetWidth(pixel_buffer: *mut c_void) -> usize;
    fn CVPixelBufferGetHeight(pixel_buffer: *mut c_void) -> usize;
    fn CVPixelBufferGetBytesPerRow(pixel_buffer: *mut c_void) -> usize;
    fn CVPixelBufferGetBaseAddress(pixel_buffer: *mut c_void) -> *mut c_void;
}

/// Owned, retained `CVPixelBufferRef` that can cross thread boundaries safely.
pub struct OwnedCvPixelBuffer {
    ptr: NonNull<c_void>,
}

unsafe impl Send for OwnedCvPixelBuffer {}
unsafe impl Sync for OwnedCvPixelBuffer {}

impl OwnedCvPixelBuffer {
    /// Retain a borrowed `CVPixelBufferRef` pointer.
    ///
    /// # Safety
    /// `raw` must be a valid non-null `CVPixelBufferRef`.
    pub unsafe fn retain_raw(raw: *mut c_void) -> Option<Self> {
        let non_null = NonNull::new(raw)?;
        unsafe {
            CVPixelBufferRetain(non_null.as_ptr());
        }
        Some(Self { ptr: non_null })
    }

    /// Take ownership of an already-retained (`+1`) `CVPixelBufferRef`.
    ///
    /// # Safety
    /// `raw` must be a valid `+1` owned `CVPixelBufferRef`.
    pub unsafe fn from_owned_raw(raw: *mut c_void) -> Option<Self> {
        NonNull::new(raw).map(|ptr| Self { ptr })
    }

    /// Allocate a BGRA32 `CVPixelBuffer` filled from CPU BGRA bytes (used for tests and fallbacks).
    pub fn from_bgra_bytes(
        width: usize,
        height: usize,
        src: &[u8],
        src_stride: usize,
    ) -> CaptureResult<Self> {
        let min_row = width * 4;
        if width == 0 || height == 0 || src_stride < min_row || src.len() < src_stride * height {
            return Err(CaptureError::Encoder(
                "invalid BGRA dimensions or stride for CVPixelBuffer".to_string(),
            ));
        }

        let mut raw_buf: *mut c_void = ptr::null_mut();
        let status = unsafe {
            CVPixelBufferCreate(
                ptr::null(),
                width,
                height,
                CV_PIXEL_FORMAT_32BGRA,
                ptr::null(),
                &mut raw_buf,
            )
        };
        if status != 0 || raw_buf.is_null() {
            return Err(CaptureError::Encoder(format!(
                "CVPixelBufferCreate(BGRA {width}x{height}) failed with OSStatus {status}"
            )));
        }
        let owned = unsafe { Self::from_owned_raw(raw_buf) }.ok_or_else(|| {
            CaptureError::Encoder("CVPixelBufferCreate returned null".to_string())
        })?;

        let lock_status = unsafe { CVPixelBufferLockBaseAddress(owned.as_ptr(), 0) };
        if lock_status != 0 {
            return Err(CaptureError::Encoder(format!(
                "CVPixelBufferLockBaseAddress failed with {lock_status}"
            )));
        }
        let dst_base = unsafe { CVPixelBufferGetBaseAddress(owned.as_ptr()) } as *mut u8;
        let dst_stride = unsafe { CVPixelBufferGetBytesPerRow(owned.as_ptr()) };
        if !dst_base.is_null() && dst_stride >= min_row {
            for row in 0..height {
                let src_row = &src[row * src_stride..row * src_stride + min_row];
                unsafe {
                    ptr::copy_nonoverlapping(
                        src_row.as_ptr(),
                        dst_base.add(row * dst_stride),
                        min_row,
                    );
                }
            }
        }
        unsafe {
            CVPixelBufferUnlockBaseAddress(owned.as_ptr(), 0);
        }
        Ok(owned)
    }

    pub fn as_ptr(&self) -> *mut c_void {
        self.ptr.as_ptr()
    }

    pub fn width(&self) -> usize {
        unsafe { CVPixelBufferGetWidth(self.ptr.as_ptr()) }
    }

    pub fn height(&self) -> usize {
        unsafe { CVPixelBufferGetHeight(self.ptr.as_ptr()) }
    }
}

impl Clone for OwnedCvPixelBuffer {
    fn clone(&self) -> Self {
        unsafe {
            CVPixelBufferRetain(self.ptr.as_ptr());
        }
        Self { ptr: self.ptr }
    }
}

impl Drop for OwnedCvPixelBuffer {
    fn drop(&mut self) {
        unsafe {
            CVPixelBufferRelease(self.ptr.as_ptr());
        }
    }
}
