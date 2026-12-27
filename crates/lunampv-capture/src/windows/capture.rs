//! Windows source enumeration (`EnumWindows` + DXGI outputs), per-window Windows Graphics
//! Capture (`WGC`), full-display DXGI Desktop Duplication, and D3D11 Video Processor GPU
//! scaling + BGRA-to-NV12 conversion.

#![cfg(target_os = "windows")]

use std::ffi::c_void;
use std::path::Path;
use std::time::{Duration, Instant};

use windows::Graphics::Capture::{
    Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
};
use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Graphics::SizeInt32;
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM, RECT};
use windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_11_0,
};
use windows::Win32::Graphics::Direct3D11::{
    D3D11_BIND_RENDER_TARGET, D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
    D3D11_MAP_READ, D3D11_MAPPED_SUBRESOURCE, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC,
    D3D11_USAGE_DEFAULT, D3D11_USAGE_STAGING, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
    D3D11_VIDEO_PROCESSOR_CONTENT_DESC, D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC,
    D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC, D3D11_VIDEO_PROCESSOR_STREAM,
    D3D11_VIDEO_USAGE_OPTIMAL_SPEED, D3D11_VPIV_DIMENSION_TEXTURE2D,
    D3D11_VPOV_DIMENSION_TEXTURE2D, D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext,
    ID3D11Multithread, ID3D11Texture2D, ID3D11VideoContext, ID3D11VideoDevice,
    ID3D11VideoProcessor, ID3D11VideoProcessorEnumerator, ID3D11VideoProcessorInputView,
    ID3D11VideoProcessorOutputView,
};
use windows::Win32::Graphics::Dwm::{DWMWA_CLOAKED, DwmGetWindowAttribute};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_FORMAT_NV12, DXGI_RATIONAL, DXGI_SAMPLE_DESC,
};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_WAIT_TIMEOUT,
    DXGI_OUTDUPL_FRAME_INFO, IDXGIAdapter, IDXGIAdapter1, IDXGIDevice, IDXGIFactory1,
    IDXGIOutput1, IDXGIOutputDuplication, IDXGIResource,
};
use windows::Win32::System::Threading::{
    CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, CreateWaitableTimerExW, INFINITE, OpenProcess,
    PROCESS_NAME_FORMAT, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
    SetWaitableTimer, TIMER_ALL_ACCESS, WaitForSingleObject,
};
use windows::Win32::System::WinRT::Direct3D11::{
    CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GWL_EXSTYLE, GetWindowLongW, GetWindowRect, GetWindowTextLengthW,
    GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible,
    WS_EX_TOOLWINDOW,
};
use windows::core::{BOOL, Interface, PCWSTR, PWSTR};

use crate::types::{CaptureError, CaptureResult, CaptureSource, CaptureSourceKind};

/// High-resolution Win32 waitable timer (~0.5 ms precision) for smooth 60 fps pacing.
pub struct HighResTimer {
    handle: Option<HANDLE>,
}

impl HighResTimer {
    pub fn new() -> Self {
        let handle = unsafe {
            CreateWaitableTimerExW(
                None,
                PCWSTR::null(),
                CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
                TIMER_ALL_ACCESS.0,
            )
        }
        .ok();
        Self { handle }
    }

    pub fn sleep(&self, dur: Duration) {
        if dur.is_zero() {
            return;
        }
        if let Some(h) = self.handle {
            let ticks_100ns = -((dur.as_nanos() / 100).max(1) as i64);
            if unsafe { SetWaitableTimer(h, &raw const ticks_100ns, 0, None, None, false) }.is_ok() {
                unsafe {
                    let _ = WaitForSingleObject(h, INFINITE);
                }
                return;
            }
        }
        if dur >= Duration::from_millis(2) {
            std::thread::sleep(dur);
        } else {
            std::thread::yield_now();
        }
    }
}

impl Default for HighResTimer {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for HighResTimer {
    fn drop(&mut self) {
        if let Some(h) = self.handle.take() {
            unsafe {
                let _ = CloseHandle(h);
            }
        }
    }
}

/// Enumerate all visible top-level non-cloaked Windows application windows and DXGI displays.
pub fn list_windows_sources() -> CaptureResult<Vec<CaptureSource>> {
    let mut sources = enumerate_top_level_windows();
    sources.extend(enumerate_dxgi_displays()?);
    sources.sort_by(|a, b| {
        let kind_ord = (a.kind as u8).cmp(&(b.kind as u8));
        if kind_ord != std::cmp::Ordering::Equal {
            return kind_ord;
        }
        b.is_primary
            .cmp(&a.is_primary)
            .then_with(|| a.app_name.to_lowercase().cmp(&b.app_name.to_lowercase()))
            .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
    });
    Ok(sources)
}

fn enumerate_top_level_windows() -> Vec<CaptureSource> {
    struct EnumCtx {
        self_pid: u32,
        out: Vec<CaptureSource>,
    }

    unsafe extern "system" fn callback(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let ctx = unsafe { &mut *(lparam.0 as *mut EnumCtx) };
        if !unsafe { IsWindowVisible(hwnd) }.as_bool() || unsafe { IsIconic(hwnd) }.as_bool() {
            return BOOL(1);
        }
        let ex_style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
        if (ex_style & WS_EX_TOOLWINDOW.0) != 0 {
            return BOOL(1);
        }
        let mut cloaked: u32 = 0;
        let _ = unsafe {
            DwmGetWindowAttribute(
                hwnd,
                DWMWA_CLOAKED,
                (&raw mut cloaked).cast::<c_void>(),
                std::mem::size_of::<u32>() as u32,
            )
        };
        if cloaked != 0 {
            return BOOL(1);
        }

        let title_len = unsafe { GetWindowTextLengthW(hwnd) };
        if title_len <= 0 {
            return BOOL(1);
        }
        let mut title_buf = vec![0u16; (title_len as usize) + 1];
        let copied = unsafe { GetWindowTextW(hwnd, &mut title_buf) };
        if copied <= 0 {
            return BOOL(1);
        }
        let title = String::from_utf16_lossy(&title_buf[..copied as usize])
            .trim()
            .to_string();
        if title.is_empty() || title == "Program Manager" {
            return BOOL(1);
        }

        let mut rect = RECT::default();
        if unsafe { GetWindowRect(hwnd, &mut rect) }.is_err() {
            return BOOL(1);
        }
        let width = (rect.right - rect.left).max(0) as u32;
        let height = (rect.bottom - rect.top).max(0) as u32;
        if width < 160 || height < 120 {
            return BOOL(1);
        }

        let mut pid: u32 = 0;
        unsafe {
            let _ = GetWindowThreadProcessId(hwnd, Some(&raw mut pid));
        }
        if pid == 0 || pid == ctx.self_pid {
            return BOOL(1);
        }

        let app_name = query_process_name(pid).unwrap_or_else(|| "Application".to_string());
        ctx.out.push(CaptureSource {
            id: format!("window:{}", hwnd.0 as usize),
            kind: CaptureSourceKind::Window,
            title,
            app_name,
            pid,
            width,
            height,
            is_primary: false,
        });
        BOOL(1)
    }

    let mut ctx = EnumCtx {
        self_pid: std::process::id(),
        out: Vec::new(),
    };
    unsafe {
        let _ = EnumWindows(Some(callback), LPARAM((&raw mut ctx) as isize));
    }
    ctx.out
}

fn query_process_name(pid: u32) -> Option<String> {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let mut buf = vec![0u16; 512];
    let mut len = buf.len() as u32;
    let ok = unsafe {
        QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_FORMAT(0),
            PWSTR(buf.as_mut_ptr()),
            &raw mut len,
        )
    };
    unsafe {
        let _ = CloseHandle(handle);
    }
    ok.ok()?;
    let path_str = String::from_utf16_lossy(&buf[..len as usize]);
    let stem = Path::new(&path_str)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Application");
    Some(match stem.to_ascii_lowercase().as_str() {
        "chrome" => "Google Chrome".to_string(),
        "msedge" => "Microsoft Edge".to_string(),
        "firefox" => "Firefox".to_string(),
        "potplayermini64" | "potplayermini" => "PotPlayer".to_string(),
        _ => stem.to_string(),
    })
}

fn enumerate_dxgi_displays() -> CaptureResult<Vec<CaptureSource>> {
    let factory: IDXGIFactory1 = unsafe { CreateDXGIFactory1() }
        .map_err(|e| CaptureError::Capture(format!("CreateDXGIFactory1 failed: {e}")))?;

    let mut displays = Vec::new();
    let mut adapter_idx = 0u32;
    let mut next_id = 0u32;

    while let Ok(adapter) = unsafe { factory.EnumAdapters1(adapter_idx) } {
        adapter_idx += 1;
        let mut output_idx = 0u32;
        while let Ok(output) = unsafe { adapter.EnumOutputs(output_idx) } {
            output_idx += 1;
            let Ok(desc) = (unsafe { output.GetDesc() }) else {
                continue;
            };
            if !desc.AttachedToDesktop.as_bool() {
                continue;
            }
            let rect = desc.DesktopCoordinates;
            let width = (rect.right - rect.left).max(16) as u32;
            let height = (rect.bottom - rect.top).max(16) as u32;
            let primary = rect.left == 0 && rect.top == 0;
            let name_len = desc
                .DeviceName
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(desc.DeviceName.len());
            let dev_name = String::from_utf16_lossy(&desc.DeviceName[..name_len]);
            let title = if primary {
                format!("Primary Display ({dev_name})")
            } else {
                format!("Display {} ({dev_name})", next_id + 1)
            };
            displays.push(CaptureSource {
                id: format!("display:{next_id}"),
                kind: CaptureSourceKind::Display,
                title,
                app_name: "Windows Display".to_string(),
                pid: 0,
                width,
                height,
                is_primary: primary,
            });
            next_id += 1;
        }
    }
    Ok(displays)
}

/// GPU D3D11 Video Processor converting BGRA textures (any source size) into scaled NV12.
struct Nv12GpuConverter {
    video_device: ID3D11VideoDevice,
    video_context: ID3D11VideoContext,
    enumerator: ID3D11VideoProcessorEnumerator,
    processor: ID3D11VideoProcessor,
    nv12_target: ID3D11Texture2D,
    nv12_output_view: ID3D11VideoProcessorOutputView,
    nv12_staging: ID3D11Texture2D,
    src_width: u32,
    src_height: u32,
    dst_width: u32,
    dst_height: u32,
}

impl Nv12GpuConverter {
    fn new(
        device: &ID3D11Device,
        context: &ID3D11DeviceContext,
        src_w: u32,
        src_h: u32,
        dst_w: u32,
        dst_h: u32,
        fps: u32,
    ) -> CaptureResult<Self> {
        let video_device: ID3D11VideoDevice = device
            .cast()
            .map_err(|e| CaptureError::Capture(format!("ID3D11VideoDevice unavailable: {e}")))?;
        let video_context: ID3D11VideoContext = context
            .cast()
            .map_err(|e| CaptureError::Capture(format!("ID3D11VideoContext unavailable: {e}")))?;

        let rate = fps.clamp(15, 60);
        let content_desc = D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
            InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
            InputFrameRate: DXGI_RATIONAL {
                Numerator: rate,
                Denominator: 1,
            },
            InputWidth: src_w.max(16),
            InputHeight: src_h.max(16),
            OutputFrameRate: DXGI_RATIONAL {
                Numerator: rate,
                Denominator: 1,
            },
            OutputWidth: dst_w,
            OutputHeight: dst_h,
            Usage: D3D11_VIDEO_USAGE_OPTIMAL_SPEED,
        };
        let enumerator = unsafe { video_device.CreateVideoProcessorEnumerator(&content_desc) }
            .map_err(|e| {
                CaptureError::Capture(format!("CreateVideoProcessorEnumerator failed: {e}"))
            })?;
        let processor = unsafe { video_device.CreateVideoProcessor(&enumerator, 0) }
            .map_err(|e| CaptureError::Capture(format!("CreateVideoProcessor failed: {e}")))?;

        let target_desc = D3D11_TEXTURE2D_DESC {
            Width: dst_w,
            Height: dst_h,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_NV12,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        };
        let mut nv12_target = None;
        unsafe { device.CreateTexture2D(&target_desc, None, Some(&raw mut nv12_target)) }
            .map_err(|e| CaptureError::Capture(format!("CreateTexture2D(NV12 target): {e}")))?;
        let nv12_target = nv12_target.ok_or_else(|| {
            CaptureError::Capture("CreateTexture2D returned null NV12 target".to_string())
        })?;

        let staging_desc = D3D11_TEXTURE2D_DESC {
            Usage: D3D11_USAGE_STAGING,
            BindFlags: 0,
            CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
            ..target_desc
        };
        let mut nv12_staging = None;
        unsafe { device.CreateTexture2D(&staging_desc, None, Some(&raw mut nv12_staging)) }
            .map_err(|e| CaptureError::Capture(format!("CreateTexture2D(NV12 staging): {e}")))?;
        let nv12_staging = nv12_staging.ok_or_else(|| {
            CaptureError::Capture("CreateTexture2D returned null NV12 staging".to_string())
        })?;

        let out_view_desc = D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
            ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
            Anonymous: unsafe { std::mem::zeroed() },
        };
        let mut nv12_output_view = None;
        unsafe {
            video_device.CreateVideoProcessorOutputView(
                &nv12_target,
                &enumerator,
                &out_view_desc,
                Some(&raw mut nv12_output_view),
            )
        }
        .map_err(|e| CaptureError::Capture(format!("CreateVideoProcessorOutputView: {e}")))?;
        let nv12_output_view = nv12_output_view.ok_or_else(|| {
            CaptureError::Capture("CreateVideoProcessorOutputView returned null".to_string())
        })?;

        Ok(Self {
            video_device,
            video_context,
            enumerator,
            processor,
            nv12_target,
            nv12_output_view,
            nv12_staging,
            src_width: src_w,
            src_height: src_h,
            dst_width: dst_w,
            dst_height: dst_h,
        })
    }

    fn convert_to_nv12(
        &self,
        context: &ID3D11DeviceContext,
        src_tex: &ID3D11Texture2D,
    ) -> CaptureResult<Vec<u8>> {
        let in_view_desc = D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
            FourCC: 0,
            ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
            Anonymous: unsafe { std::mem::zeroed() },
        };
        let mut input_view: Option<ID3D11VideoProcessorInputView> = None;
        unsafe {
            self.video_device.CreateVideoProcessorInputView(
                src_tex,
                &self.enumerator,
                &in_view_desc,
                Some(&raw mut input_view),
            )
        }
        .map_err(|e| CaptureError::Capture(format!("CreateVideoProcessorInputView: {e}")))?;

        let stream = D3D11_VIDEO_PROCESSOR_STREAM {
            Enable: true.into(),
            pInputSurface: std::mem::ManuallyDrop::new(input_view),
            ..Default::default()
        };
        let streams = [stream];
        let dst_rect = RECT {
            left: 0,
            top: 0,
            right: self.dst_width as i32,
            bottom: self.dst_height as i32,
        };
        let blt_res = unsafe {
            self.video_context.VideoProcessorSetOutputTargetRect(
                &self.processor,
                true,
                Some(&raw const dst_rect),
            );
            self.video_context.VideoProcessorBlt(
                &self.processor,
                &self.nv12_output_view,
                0,
                &streams,
            )
        };
        let [stream] = streams;
        let _ = std::mem::ManuallyDrop::into_inner(stream.pInputSurface);
        blt_res.map_err(|e| CaptureError::Capture(format!("VideoProcessorBlt failed: {e}")))?;
        unsafe {
            context.CopyResource(&self.nv12_staging, &self.nv12_target);
        }
        self.read_staging_nv12(context)
    }

    fn read_staging_nv12(&self, context: &ID3D11DeviceContext) -> CaptureResult<Vec<u8>> {
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        unsafe {
            context.Map(
                &self.nv12_staging,
                0,
                D3D11_MAP_READ,
                0,
                Some(&raw mut mapped),
            )
        }
        .map_err(|e| CaptureError::Capture(format!("Map(NV12 staging) failed: {e}")))?;

        let w = self.dst_width as usize;
        let h = self.dst_height as usize;
        let pitch = mapped.RowPitch as usize;
        let y_bytes = w * h;
        let uv_rows = h / 2;
        let uv_bytes = w * uv_rows;
        let mut nv12 = Vec::with_capacity(y_bytes + uv_bytes);
        let base = mapped.pData as *const u8;

        if pitch == w {
            let y_src = unsafe { std::slice::from_raw_parts(base, y_bytes) };
            let uv_src = unsafe { std::slice::from_raw_parts(base.add(h * pitch), uv_bytes) };
            nv12.extend_from_slice(y_src);
            nv12.extend_from_slice(uv_src);
        } else {
            for row in 0..h {
                let src = unsafe { std::slice::from_raw_parts(base.add(row * pitch), w) };
                nv12.extend_from_slice(src);
            }
            let uv_base = unsafe { base.add(h * pitch) };
            for row in 0..uv_rows {
                let src = unsafe { std::slice::from_raw_parts(uv_base.add(row * pitch), w) };
                nv12.extend_from_slice(src);
            }
        }

        unsafe {
            context.Unmap(&self.nv12_staging, 0);
        }
        Ok(nv12)
    }
}

/// Captured NV12 video frame ready for Media Foundation hardware H.264 encoding.
pub struct CapturedNv12Frame {
    pub timestamp_us: u64,
    pub nv12: Vec<u8>,
}

/// Per-window Windows Graphics Capture (WGC) capturer converting frames to scaled NV12 on GPU.
pub struct WgcWindowCapturer {
    hwnd: HWND,
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    winrt_device: IDirect3DDevice,
    _item: GraphicsCaptureItem,
    pool: Direct3D11CaptureFramePool,
    session: GraphicsCaptureSession,
    pool_size: SizeInt32,
    converter: Nv12GpuConverter,
    dst_w: u32,
    dst_h: u32,
    fps: u16,
    started_at: Instant,
    has_frame: bool,
    ro_initialized: bool,
}

unsafe impl Send for WgcWindowCapturer {}

impl WgcWindowCapturer {
    pub fn new(hwnd: HWND, dst_w: u32, dst_h: u32, fps: u16, started_at: Instant) -> CaptureResult<Self> {
        if !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
            return Err(CaptureError::SourceNotFound(
                "selected window is no longer open".to_string(),
            ));
        }

        let ro_initialized = unsafe { RoInitialize(RO_INIT_MULTITHREADED).is_ok() };

        let mut device = None;
        let mut context = None;
        let levels = [D3D_FEATURE_LEVEL_11_0];
        unsafe {
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                Default::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                Some(&levels),
                D3D11_SDK_VERSION,
                Some(&raw mut device),
                None,
                Some(&raw mut context),
            )
        }
        .map_err(|e| CaptureError::Capture(format!("D3D11CreateDevice(WGC) failed: {e}")))?;

        let device =
            device.ok_or_else(|| CaptureError::Capture("D3D11CreateDevice returned null".into()))?;
        let context = context
            .ok_or_else(|| CaptureError::Capture("D3D11CreateDevice returned null context".into()))?;

        if let Ok(mt) = device.cast::<ID3D11Multithread>() {
            unsafe {
                let _ = mt.SetMultithreadProtected(true);
            }
        }

        let dxgi_device: IDXGIDevice = device
            .cast()
            .map_err(|e| CaptureError::Capture(format!("IDXGIDevice cast failed: {e}")))?;
        let winrt_insp = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi_device) }
            .map_err(|e| CaptureError::Capture(format!("CreateDirect3D11DeviceFromDXGIDevice: {e}")))?;
        let winrt_device: IDirect3DDevice = winrt_insp
            .cast()
            .map_err(|e| CaptureError::Capture(format!("IDirect3DDevice cast failed: {e}")))?;

        let interop = windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
            .map_err(|e| CaptureError::Capture(format!("GraphicsCaptureItem interop failed: {e}")))?;
        let item: GraphicsCaptureItem = unsafe { interop.CreateForWindow(hwnd) }
            .map_err(|e| CaptureError::Capture(format!("CreateForWindow failed: {e}")))?;

        let size = item
            .Size()
            .map_err(|e| CaptureError::Capture(format!("GraphicsCaptureItem::Size failed: {e}")))?;
        let src_w = size.Width.max(16) as u32;
        let src_h = size.Height.max(16) as u32;

        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &winrt_device,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            2,
            size,
        )
        .map_err(|e| CaptureError::Capture(format!("CreateFreeThreaded failed: {e}")))?;

        let session = pool
            .CreateCaptureSession(&item)
            .map_err(|e| CaptureError::Capture(format!("CreateCaptureSession failed: {e}")))?;
        let _ = session.SetIsCursorCaptureEnabled(false);
        let _ = session.SetIsBorderRequired(false);
        session
            .StartCapture()
            .map_err(|e| CaptureError::Capture(format!("WGC StartCapture failed: {e}")))?;

        let converter = Nv12GpuConverter::new(
            &device,
            &context,
            src_w,
            src_h,
            dst_w,
            dst_h,
            u32::from(fps),
        )?;

        Ok(Self {
            hwnd,
            device,
            context,
            winrt_device,
            _item: item,
            pool,
            session,
            pool_size: size,
            converter,
            dst_w,
            dst_h,
            fps,
            started_at,
            has_frame: false,
            ro_initialized,
        })
    }

    pub fn try_grab_frame(&mut self) -> CaptureResult<Option<CapturedNv12Frame>> {
        if !unsafe { IsWindow(Some(self.hwnd)) }.as_bool() {
            return Err(CaptureError::SourceNotFound(
                "shared window was closed".to_string(),
            ));
        }

        // Drain to the newest available frame in the 2-frame WGC pool to keep latency minimal.
        let mut latest = None;
        while let Ok(frame) = self.pool.TryGetNextFrame() {
            latest = Some(frame);
        }

        let Some(frame) = latest else {
            return Ok(None);
        };

        let content_size = frame.ContentSize().unwrap_or(self.pool_size);
        let cw = content_size.Width.max(16) as u32;
        let ch = content_size.Height.max(16) as u32;

        if content_size.Width != self.pool_size.Width || content_size.Height != self.pool_size.Height
        {
            self.pool_size = content_size;
            let _ = self.pool.Recreate(
                &self.winrt_device,
                DirectXPixelFormat::B8G8R8A8UIntNormalized,
                2,
                content_size,
            );
        }

        if (cw != self.converter.src_width || ch != self.converter.src_height)
            && let Ok(fresh_conv) = Nv12GpuConverter::new(
                &self.device,
                &self.context,
                cw,
                ch,
                self.dst_w,
                self.dst_h,
                u32::from(self.fps),
            )
        {
            self.converter = fresh_conv;
        }

        let surface = frame
            .Surface()
            .map_err(|e| CaptureError::Capture(format!("WGC frame.Surface failed: {e}")))?;
        let access: IDirect3DDxgiInterfaceAccess = surface.cast().map_err(|e| {
            CaptureError::Capture(format!("IDirect3DDxgiInterfaceAccess cast failed: {e}"))
        })?;
        let tex: ID3D11Texture2D = unsafe { access.GetInterface() }
            .map_err(|e| CaptureError::Capture(format!("GetInterface(ID3D11Texture2D): {e}")))?;

        let nv12 = self.converter.convert_to_nv12(&self.context, &tex)?;
        self.has_frame = true;
        let _ = frame.Close();

        Ok(Some(CapturedNv12Frame {
            timestamp_us: self.started_at.elapsed().as_micros() as u64,
            nv12,
        }))
    }

    pub fn repeat_latest_frame(&self) -> CaptureResult<Option<CapturedNv12Frame>> {
        if !self.has_frame {
            return Ok(None);
        }
        let nv12 = self.converter.read_staging_nv12(&self.context)?;
        Ok(Some(CapturedNv12Frame {
            timestamp_us: self.started_at.elapsed().as_micros() as u64,
            nv12,
        }))
    }
}

impl Drop for WgcWindowCapturer {
    fn drop(&mut self) {
        let _ = self.session.Close();
        let _ = self.pool.Close();
        if self.ro_initialized {
            unsafe { RoUninitialize() };
        }
    }
}

/// Full-display DXGI Desktop Duplication capturer converting frames to scaled NV12 on GPU.
pub struct DxgiDisplayCapturer {
    device: ID3D11Device,
    output1: IDXGIOutput1,
    context: ID3D11DeviceContext,
    duplication: IDXGIOutputDuplication,
    converter: Nv12GpuConverter,
    started_at: Instant,
    has_frame: bool,
}

unsafe impl Send for DxgiDisplayCapturer {}

impl DxgiDisplayCapturer {
    pub fn new(
        display_index: u32,
        dst_w: u32,
        dst_h: u32,
        fps: u16,
        started_at: Instant,
    ) -> CaptureResult<Self> {
        let (adapter, output1, src_w, src_h) = find_dxgi_output(display_index)?;
        let base_adapter: IDXGIAdapter = adapter
            .cast()
            .map_err(|e| CaptureError::Capture(format!("IDXGIAdapter cast failed: {e}")))?;

        let mut device = None;
        let mut context = None;
        let levels = [D3D_FEATURE_LEVEL_11_0];
        unsafe {
            D3D11CreateDevice(
                &base_adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                Default::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                Some(&levels),
                D3D11_SDK_VERSION,
                Some(&raw mut device),
                None,
                Some(&raw mut context),
            )
        }
        .map_err(|e| CaptureError::Capture(format!("D3D11CreateDevice(DXGI) failed: {e}")))?;

        let device =
            device.ok_or_else(|| CaptureError::Capture("D3D11CreateDevice returned null".into()))?;
        let context = context
            .ok_or_else(|| CaptureError::Capture("D3D11CreateDevice returned null context".into()))?;

        let duplication = unsafe { output1.DuplicateOutput(&device) }
            .map_err(|e| CaptureError::Capture(format!("DuplicateOutput failed: {e}")))?;

        let converter = Nv12GpuConverter::new(
            &device,
            &context,
            src_w,
            src_h,
            dst_w,
            dst_h,
            u32::from(fps),
        )?;

        Ok(Self {
            device,
            output1,
            context,
            duplication,
            converter,
            started_at,
            has_frame: false,
        })
    }

    pub fn try_grab_frame(&mut self, timeout_ms: u32) -> CaptureResult<Option<CapturedNv12Frame>> {
        let mut frame_info = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut resource: Option<IDXGIResource> = None;
        let res = unsafe {
            self.duplication
                .AcquireNextFrame(timeout_ms, &mut frame_info, &mut resource)
        };

        match res {
            Ok(()) => {
                let converted = if let Some(res_obj) = resource {
                    let tex: ID3D11Texture2D = res_obj.cast().map_err(|e| {
                        CaptureError::Capture(format!("IDXGIResource -> ID3D11Texture2D: {e}"))
                    })?;
                    let nv12 = self.converter.convert_to_nv12(&self.context, &tex)?;
                    self.has_frame = true;
                    Some(CapturedNv12Frame {
                        timestamp_us: self.started_at.elapsed().as_micros() as u64,
                        nv12,
                    })
                } else {
                    None
                };
                unsafe {
                    let _ = self.duplication.ReleaseFrame();
                }
                Ok(converted)
            }
            Err(err) if err.code() == DXGI_ERROR_WAIT_TIMEOUT => Ok(None),
            Err(err) if err.code() == DXGI_ERROR_ACCESS_LOST => {
                if let Ok(fresh) = unsafe { self.output1.DuplicateOutput(&self.device) } {
                    self.duplication = fresh;
                }
                Ok(None)
            }
            Err(err) => Err(CaptureError::Capture(format!(
                "DXGI AcquireNextFrame failed: {err}"
            ))),
        }
    }

    pub fn repeat_latest_frame(&self) -> CaptureResult<Option<CapturedNv12Frame>> {
        if !self.has_frame {
            return Ok(None);
        }
        let nv12 = self.converter.read_staging_nv12(&self.context)?;
        Ok(Some(CapturedNv12Frame {
            timestamp_us: self.started_at.elapsed().as_micros() as u64,
            nv12,
        }))
    }
}

fn find_dxgi_output(display_index: u32) -> CaptureResult<(IDXGIAdapter1, IDXGIOutput1, u32, u32)> {
    let factory: IDXGIFactory1 = unsafe { CreateDXGIFactory1() }
        .map_err(|e| CaptureError::Capture(format!("CreateDXGIFactory1 failed: {e}")))?;

    let mut adapter_idx = 0u32;
    let mut cur_id = 0u32;
    while let Ok(adapter) = unsafe { factory.EnumAdapters1(adapter_idx) } {
        adapter_idx += 1;
        let mut output_idx = 0u32;
        while let Ok(output) = unsafe { adapter.EnumOutputs(output_idx) } {
            output_idx += 1;
            let Ok(desc) = (unsafe { output.GetDesc() }) else {
                continue;
            };
            if !desc.AttachedToDesktop.as_bool() {
                continue;
            }
            if cur_id == display_index {
                let output1: IDXGIOutput1 = output
                    .cast()
                    .map_err(|e| CaptureError::Capture(format!("IDXGIOutput1 cast: {e}")))?;
                let rect = desc.DesktopCoordinates;
                let w = (rect.right - rect.left).max(16) as u32;
                let h = (rect.bottom - rect.top).max(16) as u32;
                return Ok((adapter, output1, w, h));
            }
            cur_id += 1;
        }
    }
    Err(CaptureError::SourceNotFound(format!(
        "display:{display_index} not found"
    )))
}
