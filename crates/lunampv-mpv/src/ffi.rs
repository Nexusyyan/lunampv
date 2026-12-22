//! Dynamic libmpv C FFI loader, mpv_node JSON conversions, and library path resolution.

use crate::types::{MpvError, Result};
use libloading::Library;
use serde_json::{Map, Number, Value};
use std::ffi::{CStr, CString};
use std::os::raw::{c_char, c_double, c_int, c_ulong, c_void};
use std::path::{Path, PathBuf};

#[repr(C)]
pub(crate) struct MpvHandle {
    _private: [u8; 0],
}

#[repr(C)]
#[allow(dead_code)]
pub(crate) struct MpvEvent {
    pub event_id: c_int,
    pub error: c_int,
    pub reply_userdata: u64,
    pub data: *mut c_void,
}

#[repr(C)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[allow(dead_code)]
pub(crate) enum MpvFormat {
    None = 0,
    String = 1,
    OsdString = 2,
    Flag = 3,
    Int64 = 4,
    Double = 5,
    Node = 6,
    NodeArray = 7,
    NodeMap = 8,
    ByteArray = 9,
}

#[repr(C)]
#[allow(dead_code)]
pub(crate) union MpvNodeUnion {
    pub string: *mut c_char,
    pub flag: c_int,
    pub int64: i64,
    pub double: c_double,
    pub list: *mut MpvNodeList,
    pub byte_array: *mut MpvByteArray,
}

#[repr(C)]
pub(crate) struct MpvNode {
    pub u: MpvNodeUnion,
    pub format: c_int,
}

#[repr(C)]
pub(crate) struct MpvNodeList {
    pub num: c_int,
    pub values: *mut MpvNode,
    pub keys: *mut *mut c_char,
}

#[repr(C)]
#[allow(dead_code)]
pub(crate) struct MpvByteArray {
    pub data: *mut c_void,
    pub size: usize,
}

pub(crate) type FnClientApiVersion = unsafe extern "C" fn() -> c_ulong;
pub(crate) type FnCreate = unsafe extern "C" fn() -> *mut MpvHandle;
pub(crate) type FnInitialize = unsafe extern "C" fn(*mut MpvHandle) -> c_int;
pub(crate) type FnTerminateDestroy = unsafe extern "C" fn(*mut MpvHandle);
pub(crate) type FnSetOptionString =
    unsafe extern "C" fn(*mut MpvHandle, *const c_char, *const c_char) -> c_int;
pub(crate) type FnSetProperty =
    unsafe extern "C" fn(*mut MpvHandle, *const c_char, c_int, *mut c_void) -> c_int;
pub(crate) type FnSetPropertyString =
    unsafe extern "C" fn(*mut MpvHandle, *const c_char, *const c_char) -> c_int;
pub(crate) type FnGetProperty =
    unsafe extern "C" fn(*mut MpvHandle, *const c_char, c_int, *mut c_void) -> c_int;
pub(crate) type FnGetPropertyString = unsafe extern "C" fn(*mut MpvHandle, *const c_char) -> *mut c_char;
pub(crate) type FnFreeNodeContents = unsafe extern "C" fn(*mut MpvNode);
pub(crate) type FnCommand = unsafe extern "C" fn(*mut MpvHandle, *const *const c_char) -> c_int;
pub(crate) type FnCommandString = unsafe extern "C" fn(*mut MpvHandle, *const c_char) -> c_int;
pub(crate) type FnWaitEvent = unsafe extern "C" fn(*mut MpvHandle, c_double) -> *mut MpvEvent;
pub(crate) type FnWakeup = unsafe extern "C" fn(*mut MpvHandle);
pub(crate) type FnFree = unsafe extern "C" fn(*mut c_void);
pub(crate) type FnErrorString = unsafe extern "C" fn(c_int) -> *const c_char;

pub(crate) struct MpvRawApi {
    _lib: Library,
    pub client_api_version: Option<FnClientApiVersion>,
    pub create: FnCreate,
    pub initialize: FnInitialize,
    pub terminate_destroy: FnTerminateDestroy,
    pub set_option_string: FnSetOptionString,
    pub set_property: FnSetProperty,
    pub set_property_string: FnSetPropertyString,
    pub get_property: FnGetProperty,
    pub get_property_string: FnGetPropertyString,
    pub free_node_contents: FnFreeNodeContents,
    pub command: FnCommand,
    pub command_string: FnCommandString,
    pub wait_event: FnWaitEvent,
    pub wakeup: FnWakeup,
    pub free: FnFree,
    pub error_string: FnErrorString,
}

impl MpvRawApi {
    pub(crate) unsafe fn load(path: &Path) -> Result<Self> {
        let lib = unsafe { Library::new(path) }.map_err(|err| MpvError::LibraryLoad {
            path: path.display().to_string(),
            reason: err.to_string(),
        })?;

        macro_rules! load_sym {
            ($name:literal, $ty:ty) => {{
                let sym = unsafe { lib.get::<$ty>($name) }.map_err(|_| {
                    MpvError::MissingSymbol(
                        std::str::from_utf8($name)
                            .unwrap_or("unknown")
                            .trim_end_matches('\0'),
                    )
                })?;
                *sym
            }};
        }

        let client_api_version = unsafe { lib.get::<FnClientApiVersion>(b"mpv_client_api_version\0") }
            .ok()
            .map(|s| *s);
        let create = load_sym!(b"mpv_create\0", FnCreate);
        let initialize = load_sym!(b"mpv_initialize\0", FnInitialize);
        let terminate_destroy = load_sym!(b"mpv_terminate_destroy\0", FnTerminateDestroy);
        let set_option_string = load_sym!(b"mpv_set_option_string\0", FnSetOptionString);
        let set_property = load_sym!(b"mpv_set_property\0", FnSetProperty);
        let set_property_string = load_sym!(b"mpv_set_property_string\0", FnSetPropertyString);
        let get_property = load_sym!(b"mpv_get_property\0", FnGetProperty);
        let get_property_string = load_sym!(b"mpv_get_property_string\0", FnGetPropertyString);
        let free_node_contents = load_sym!(b"mpv_free_node_contents\0", FnFreeNodeContents);
        let command = load_sym!(b"mpv_command\0", FnCommand);
        let command_string = load_sym!(b"mpv_command_string\0", FnCommandString);
        let wait_event = load_sym!(b"mpv_wait_event\0", FnWaitEvent);
        let wakeup = load_sym!(b"mpv_wakeup\0", FnWakeup);
        let free = load_sym!(b"mpv_free\0", FnFree);
        let error_string = load_sym!(b"mpv_error_string\0", FnErrorString);

        Ok(Self {
            _lib: lib,
            client_api_version,
            create,
            initialize,
            terminate_destroy,
            set_option_string,
            set_property,
            set_property_string,
            get_property,
            get_property_string,
            free_node_contents,
            command,
            command_string,
            wait_event,
            wakeup,
            free,
            error_string,
        })
    }

    pub(crate) fn api_version_string(&self) -> String {
        match self.client_api_version {
            Some(f) => {
                let raw = unsafe { f() };
                let major = (raw >> 16) & 0xffff;
                let minor = raw & 0xffff;
                format!("{major}.{minor}")
            }
            None => "unknown".to_string(),
        }
    }

    pub(crate) fn err_text(&self, code: c_int) -> String {
        unsafe {
            let ptr = (self.error_string)(code);
            if ptr.is_null() {
                format!("mpv error {code}")
            } else {
                CStr::from_ptr(ptr).to_string_lossy().into_owned()
            }
        }
    }

    pub(crate) fn check(&self, code: c_int) -> Result<()> {
        if code >= 0 {
            Ok(())
        } else {
            Err(MpvError::Api {
                code,
                message: self.err_text(code),
            })
        }
    }
}

/// Convert a libmpv `MpvNode` returned by `mpv_get_property(..., MPV_FORMAT_NODE, ...)` into JSON.
pub(crate) unsafe fn mpv_node_to_json(node: &MpvNode) -> Value {
    const FMT_NONE: c_int = MpvFormat::None as c_int;
    const FMT_STRING: c_int = MpvFormat::String as c_int;
    const FMT_OSD_STRING: c_int = MpvFormat::OsdString as c_int;
    const FMT_FLAG: c_int = MpvFormat::Flag as c_int;
    const FMT_INT64: c_int = MpvFormat::Int64 as c_int;
    const FMT_DOUBLE: c_int = MpvFormat::Double as c_int;
    const FMT_NODE_ARRAY: c_int = MpvFormat::NodeArray as c_int;
    const FMT_NODE_MAP: c_int = MpvFormat::NodeMap as c_int;
    const FMT_BYTE_ARRAY: c_int = MpvFormat::ByteArray as c_int;

    match node.format {
        FMT_NONE => Value::Null,
        FMT_STRING | FMT_OSD_STRING => unsafe {
            if node.u.string.is_null() {
                Value::String(String::new())
            } else {
                Value::String(CStr::from_ptr(node.u.string).to_string_lossy().into_owned())
            }
        },
        FMT_FLAG => unsafe { Value::Bool(node.u.flag != 0) },
        FMT_INT64 => unsafe { Value::Number(Number::from(node.u.int64)) },
        FMT_DOUBLE => unsafe {
            let v = node.u.double;
            Number::from_f64(v).map(Value::Number).unwrap_or(Value::Null)
        },
        FMT_NODE_ARRAY => unsafe {
            if node.u.list.is_null() {
                return Value::Array(Vec::new());
            }
            let list = &*node.u.list;
            if list.num <= 0 || list.values.is_null() {
                return Value::Array(Vec::new());
            }
            let count = list.num as usize;
            let slice = std::slice::from_raw_parts(list.values, count);
            Value::Array(slice.iter().map(|item| mpv_node_to_json(item)).collect())
        },
        FMT_NODE_MAP => unsafe {
            if node.u.list.is_null() {
                return Value::Object(Map::new());
            }
            let list = &*node.u.list;
            if list.num <= 0 || list.values.is_null() || list.keys.is_null() {
                return Value::Object(Map::new());
            }
            let count = list.num as usize;
            let values = std::slice::from_raw_parts(list.values, count);
            let keys = std::slice::from_raw_parts(list.keys, count);
            let mut map = Map::with_capacity(count);
            for i in 0..count {
                if keys[i].is_null() {
                    continue;
                }
                let k = CStr::from_ptr(keys[i]).to_string_lossy().into_owned();
                map.insert(k, mpv_node_to_json(&values[i]));
            }
            Value::Object(map)
        },
        FMT_BYTE_ARRAY => Value::Null,
        _ => Value::Null,
    }
}

/// Arena owning backing CStrings and MpvNodeList buffers while passing a JSON tree to libmpv.
pub(crate) struct MpvNodeArena {
    cstrings: Vec<CString>,
    node_vecs: Vec<Box<[MpvNode]>>,
    key_vecs: Vec<Box<[*mut c_char]>>,
    // Box preserves stable heap addresses for MpvNode.u.list across Vec growth on nested nodes.
    #[allow(clippy::vec_box)]
    lists: Vec<Box<MpvNodeList>>,
}

impl MpvNodeArena {
    pub(crate) fn new() -> Self {
        Self {
            cstrings: Vec::new(),
            node_vecs: Vec::new(),
            key_vecs: Vec::new(),
            lists: Vec::new(),
        }
    }

    fn alloc_cstring(&mut self, s: &str) -> Result<*mut c_char> {
        let cs = CString::new(s).map_err(|_| MpvError::InteriorNul)?;
        let ptr = cs.as_ptr() as *mut c_char;
        self.cstrings.push(cs);
        Ok(ptr)
    }

    pub(crate) fn build_node(&mut self, value: &Value) -> Result<MpvNode> {
        match value {
            Value::Null => Ok(MpvNode {
                u: MpvNodeUnion { int64: 0 },
                format: MpvFormat::None as c_int,
            }),
            Value::Bool(b) => Ok(MpvNode {
                u: MpvNodeUnion {
                    flag: if *b { 1 } else { 0 },
                },
                format: MpvFormat::Flag as c_int,
            }),
            Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    Ok(MpvNode {
                        u: MpvNodeUnion { int64: i },
                        format: MpvFormat::Int64 as c_int,
                    })
                } else if let Some(f) = n.as_f64().filter(|v| v.is_finite()) {
                    Ok(MpvNode {
                        u: MpvNodeUnion { double: f },
                        format: MpvFormat::Double as c_int,
                    })
                } else {
                    Err(MpvError::InvalidArgument(
                        "numeric property value is not finite".to_string(),
                    ))
                }
            }
            Value::String(s) => {
                let ptr = self.alloc_cstring(s)?;
                Ok(MpvNode {
                    u: MpvNodeUnion { string: ptr },
                    format: MpvFormat::String as c_int,
                })
            }
            Value::Array(items) => {
                let mut nodes = Vec::with_capacity(items.len());
                for item in items {
                    nodes.push(self.build_node(item)?);
                }
                let mut boxed_nodes = nodes.into_boxed_slice();
                let values_ptr = if boxed_nodes.is_empty() {
                    std::ptr::null_mut()
                } else {
                    boxed_nodes.as_mut_ptr()
                };
                let num = c_int::try_from(boxed_nodes.len())
                    .map_err(|_| MpvError::InvalidArgument("array too large".to_string()))?;
                self.node_vecs.push(boxed_nodes);

                let mut boxed_list = Box::new(MpvNodeList {
                    num,
                    values: values_ptr,
                    keys: std::ptr::null_mut(),
                });
                let list_ptr: *mut MpvNodeList = &mut *boxed_list;
                self.lists.push(boxed_list);

                Ok(MpvNode {
                    u: MpvNodeUnion { list: list_ptr },
                    format: MpvFormat::NodeArray as c_int,
                })
            }
            Value::Object(map) => {
                let mut nodes = Vec::with_capacity(map.len());
                let mut keys = Vec::with_capacity(map.len());
                for (k, v) in map {
                    keys.push(self.alloc_cstring(k)?);
                    nodes.push(self.build_node(v)?);
                }
                let mut boxed_nodes = nodes.into_boxed_slice();
                let mut boxed_keys = keys.into_boxed_slice();
                let values_ptr = if boxed_nodes.is_empty() {
                    std::ptr::null_mut()
                } else {
                    boxed_nodes.as_mut_ptr()
                };
                let keys_ptr = if boxed_keys.is_empty() {
                    std::ptr::null_mut()
                } else {
                    boxed_keys.as_mut_ptr()
                };
                let num = c_int::try_from(boxed_nodes.len())
                    .map_err(|_| MpvError::InvalidArgument("map too large".to_string()))?;
                self.node_vecs.push(boxed_nodes);
                self.key_vecs.push(boxed_keys);

                let mut boxed_list = Box::new(MpvNodeList {
                    num,
                    values: values_ptr,
                    keys: keys_ptr,
                });
                let list_ptr: *mut MpvNodeList = &mut *boxed_list;
                self.lists.push(boxed_list);

                Ok(MpvNode {
                    u: MpvNodeUnion { list: list_ptr },
                    format: MpvFormat::NodeMap as c_int,
                })
            }
        }
    }
}

/// Ordered candidate search list for locating the dynamic libmpv library on any OS.
pub fn resolve_libmpv_candidates_for_os(
    exe_dir: Option<&Path>,
    env_override: Option<&str>,
    workspace_root: Option<&Path>,
    os: &str,
) -> Vec<PathBuf> {
    let mut out = Vec::new();

    if let Some(raw) = env_override {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            out.push(PathBuf::from(trimmed));
        }
    }

    match os {
        "macos" => {
            if let Some(dir) = exe_dir {
                out.push(dir.join("../Frameworks/libmpv.2.dylib"));
                out.push(dir.join("../Resources/runtime/macos/libmpv.2.dylib"));
                out.push(dir.join("libmpv.2.dylib"));
                out.push(dir.join("runtime/macos/libmpv.2.dylib"));
            }
            if let Some(root) = workspace_root {
                out.push(root.join("src-tauri/runtime/macos/libmpv.2.dylib"));
            }
            out.push(PathBuf::from("libmpv.2.dylib"));
        }
        "windows" => {
            if let Some(dir) = exe_dir {
                out.push(dir.join("libmpv-2.dll"));
                out.push(dir.join("runtime/windows/libmpv-2.dll"));
            }
            if let Some(root) = workspace_root {
                out.push(root.join("src-tauri/runtime/windows/libmpv-2.dll"));
            }
            out.push(PathBuf::from("libmpv-2.dll"));
        }
        _ => {
            if let Some(dir) = exe_dir {
                out.push(dir.join("libmpv.so.2"));
                out.push(dir.join("runtime/linux/libmpv.so.2"));
            }
            out.push(PathBuf::from("libmpv.so.2"));
        }
    }

    out
}

pub fn resolve_libmpv_candidates(exe_dir: Option<&Path>) -> Vec<PathBuf> {
    let env_override = std::env::var("LUNAMPV_LIBMPV_PATH").ok();
    let workspace_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .map(Path::to_path_buf);

    resolve_libmpv_candidates_for_os(
        exe_dir,
        env_override.as_deref(),
        workspace_root.as_deref(),
        std::env::consts::OS,
    )
}

pub fn find_existing_libmpv_path() -> Option<PathBuf> {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    let candidates = resolve_libmpv_candidates(exe_dir.as_deref());
    for cand in candidates {
        if cand.exists() {
            return Some(cand.canonicalize().unwrap_or(cand));
        }
    }
    None
}

pub fn resolve_libmpv_path() -> PathBuf {
    if let Some(existing) = find_existing_libmpv_path() {
        return existing;
    }
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    resolve_libmpv_candidates(exe_dir.as_deref())
        .into_iter()
        .last()
        .unwrap_or_else(|| PathBuf::from("libmpv"))
}
