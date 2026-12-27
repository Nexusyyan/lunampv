export type Locale = "en" | "zh-CN";
export type LocalePreference = "auto" | Locale;
export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";
export type KeymapPresetId = "iina" | "potplayer";
export type OverlayMode = "single" | "owned";
export type GlassMode = "css" | "native" | "opaque";
export type TrayClickAction = "popover" | "window";

export interface AppSettings {
  locale: LocalePreference;
  theme: ThemePreference;
  keymap_preset: KeymapPresetId;
  overlay_mode: OverlayMode;
  glass_mode: GlassMode;
  auto_hide_ms: number;
  watch_later_enabled: boolean;
  auto_play_next?: boolean;
  auto_scan_folder?: boolean;
  keyframe_seek?: boolean;
  hwdec: string;
  gpu_api: string;
  screenshot_dir: string | null;
  tray_click_action: TrayClickAction;
  volume: number;
  speed: number;
  muted: boolean;
  window_x?: number | null;
  window_y?: number | null;
  window_width?: number | null;
  window_height?: number | null;
  window_maximized?: boolean;
  custom_mpv_options: string[];
  custom_keymaps?: Record<string, string>;
}

export type SettingsPatch = Partial<AppSettings>;

export interface MpvInitInfo {
  wid: number;
  libmpv_path: string;
  api_version: string;
  vo: string;
  gpu_api: string;
  gpu_context: string;
  hwdec: string;
  shader_cache_dir: string;
}

export interface MpvTelemetry {
  initialized?: boolean;
  libmpv_path?: string;
  wid?: number;
  current_vo: string;
  gpu_context: string;
  gpu_api?: string;
  hwdec_current: string;
  video_width: number;
  video_height: number;
  osd_width: number;
  osd_height: number;
  display_fps: number;
  estimated_vf_fps: number;
  vo_drop: number;
  dec_drop: number;
  vo_delayed: number;
  time_pos: number;
  duration: number;
  pause: boolean;
  volume: number;
  mute: boolean;
  speed: number;
  filename: string;
  media_title: string;
  glsl_shaders: string;
  vf: string;
  sub_delay: number;
  sub_scale: number;
  eof_reached: boolean;
  idle_active: boolean;
  path: string;
  captured_at_ms?: number;
  last_error?: string | null;
}

export interface MpvMediaStats {
  file_format: string;
  file_size: number;
  video_codec: string;
  video_format: string;
  video_pixel_format: string;
  video_width: number;
  video_height: number;
  osd_width: number;
  osd_height: number;
  container_fps: number;
  estimated_vf_fps: number;
  display_fps: number;
  video_bitrate: number;
  colormatrix: string;
  primaries: string;
  gamma: string;
  sig_peak: number;
  audio_codec: string;
  audio_channels: number;
  audio_sample_rate: number;
  audio_format: string;
  audio_bitrate: number;
  current_vo: string;
  gpu_api: string;
  gpu_context: string;
  hwdec_current: string;
  video_sync: string;
  avsync: number;
  vo_drop: number;
  dec_drop: number;
  vo_delayed: number;
  mistimed_frames: number;
  cache_duration: number;
  cache_fw_bytes: number;
  cache_buffering_state: number;
  paused_for_cache: boolean;
  glsl_shaders: string;
  vf: string;
}

export interface TrackInfo {
  id: number;
  type: "video" | "audio" | "sub" | string;
  track_type?: "video" | "audio" | "sub" | string;
  title: string | null;
  lang: string | null;
  codec: string | null;
  selected: boolean;
  external: boolean;
  default: boolean;
  forced?: boolean;
  demux_w?: number | null;
  demux_h?: number | null;
  demux_fps?: number | null;
  audio_channels?: number | null;
  sample_rate?: number | null;
}

export interface ChapterInfo {
  index: number;
  title: string;
  time: number;
}

export interface BenchmarkReport {
  label?: string;
  platform?: string;
  duration_secs: number;
  warmup_secs?: number;
  sample_count?: number;
  current_vo?: string;
  gpu_context?: string;
  gpu_api?: string;
  hwdec_current?: string;
  video_width?: number;
  video_height?: number;
  osd_width?: number;
  osd_height?: number;
  display_fps?: number;
  avg_vf_fps: number;
  min_vf_fps: number;
  max_vf_fps: number;
  vo_drop_delta: number;
  dec_drop_delta: number;
  vo_delayed_delta: number;
  total_vo_drop_end?: number;
  total_dec_drop_end?: number;
  glsl_shaders?: string;
  vf?: string;
  pass_zero_drops: boolean;
}

export interface HistoryEntry {
  path: string;
  title: string;
  last_position: number;
  duration: number;
  updated_at: string;
}

export interface PlaylistItem {
  path: string;
  title: string;
  duration: number | null;
}

export type PlaylistRepeatMode = "off" | "all" | "one";

export interface PlaylistState {
  items: PlaylistItem[];
  current_index: number | null;
  repeat_mode?: PlaylistRepeatMode;
}

export interface PlatformInfo {
  os: "macos" | "windows" | "linux";
  arch: string;
  app_version: string;
  overlay_mode: OverlayMode;
  os_theme: ResolvedTheme;
  supports_backdrop_blur: boolean;
}

export interface NativeGlassRect {
  visible: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  radius: number;
}

export type PluginSlotType =
  | "hud-overlay"
  | "inspector-tab"
  | "empty-state-action"
  | "toolbar-action"
  | "settings-tab";

export type PluginCapability =
  | "mpv"
  | "ws"
  | "http-range-share"
  | "screen-capture"
  | "keychain"
  | "subprocess"
  | "storage"
  | "http-fetch"
  | "fs-read-shaders";

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  apiVersion?: string;
  api_version?: string;
  entry: string;
  slots: PluginSlotType[];
  capabilities: PluginCapability[];
  locales?: Record<string, string>;
}

/** Raw shape returned by lunampv-plugin::PluginInfo */
export interface RawPluginInfo {
  manifest?: PluginManifest;
  origin?: "builtin" | "user";
  id?: string;
  name?: string;
  version?: string;
  description?: string;
  author?: string;
  api_version?: string;
  apiVersion?: string;
  entry?: string;
  slots?: PluginSlotType[];
  capabilities?: PluginCapability[];
  granted_capabilities: PluginCapability[];
  enabled: boolean;
  builtin?: boolean;
  root_dir: string;
  bundled_files?: string[];
  module_sources?: Record<string, string>;
  entry_source?: string;
  locales?: Record<string, Record<string, string>>;
}

/** Normalized plugin record consumed by UI & PluginRuntime */
export interface PluginRecord {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  api_version: string;
  entry: string;
  slots: PluginSlotType[];
  capabilities: PluginCapability[];
  granted_capabilities: PluginCapability[];
  enabled: boolean;
  builtin: boolean;
  root_dir: string;
  bundled_files: string[];
  declared_locales: Record<string, string>;
  module_sources?: Record<string, string>;
  locales?: Record<string, Record<string, string>>;
}

export interface SubprocessOutput {
  exit_code: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

export interface HttpShareInfo {
  share_id: string;
  port: number;
  quic_port?: number;
  cert_sha256?: string;
  token: string;
  filename: string;
  file_size: number;
  mime_type: string;
  urls: string[];
  local_url: string;
}

export type CaptureSourceKind = "window" | "display";
export type CaptureAudioMode = "process" | "system" | "none";

export interface CaptureSource {
  id: string;
  kind: CaptureSourceKind;
  title: string;
  app_name: string;
  pid: number;
  width: number;
  height: number;
  is_primary: boolean;
}

export interface LiveShareConfig {
  source_id: string;
  max_height?: number;
  fps?: number;
  bitrate_kbps?: number;
  audio_mode?: CaptureAudioMode;
  bind_addr?: string | null;
}

export interface LiveShareStatus {
  share_id: string;
  plugin_id: string;
  source_id: string;
  source_kind: CaptureSourceKind;
  source_title: string;
  app_name: string;
  urls: string[];
  local_url: string;
  port: number;
  width: number;
  height: number;
  fps: number;
  bitrate_kbps: number;
  encoder: string;
  audio_mode: CaptureAudioMode;
  clients: number;
  frames_encoded: number;
  started_at_ms: number;
}

export interface HttpFetchRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | null;
  timeout_ms?: number;
}

export interface HttpFetchResponse {
  status: number;
  headers: Record<string, string>;
  set_cookies: string[];
  body_text: string;
  body_base64: string;
}

export interface LocalFileEntry {
  name: string;
  path: string;
  extension: string;
  size_bytes: number;
}

export interface ReleaseNoteSection {
  heading: string;
  items: string[];
}

export interface FormattedReleaseNotes {
  summary: string | null;
  sections: ReleaseNoteSection[];
  has_changelog: boolean;
}

export interface UpdateCheckResult {
  current_version: string;
  latest_version: string;
  latest_tag: string;
  update_available: boolean;
  no_release_yet: boolean;
  release_url: string;
  release_notes_raw: string;
  release_notes: string;
  release_notes_structured?: FormattedReleaseNotes;
  asset_name: string | null;
  asset_download_url: string | null;
  asset_size: number | null;
  checksums_url: string | null;
  in_app_update_supported: boolean;
  unsupported_reason: string | null;
  checked_at: string;
}

export interface UpdateApplyResult {
  success: boolean;
  from_version: string;
  to_version: string;
  to_tag: string;
  error: string | null;
  applied_at: string;
}

export interface UpdaterProgressEvent {
  stage:
    | "idle"
    | "checking"
    | "downloading"
    | "verifying"
    | "extracting"
    | "ready-to-restart"
    | "restarting"
    | "failed";
  downloaded_bytes: number;
  total_bytes: number | null;
  percent: number | null;
  message: string;
}

export interface TraySyncState {
  playing: boolean;
  has_media: boolean;
  title: string;
  time_pos: number;
  duration: number;
  plugin_status: string | null;
  plugin_icon?: string | null;
  theme: ResolvedTheme;
  locale: Locale;
  warning: boolean;
}

export interface PluginWsMessageEvent {
  plugin_id: string;
  conn_id: string;
  data?: string;
  payload?: string;
}

export interface PluginWsClosedEvent {
  plugin_id: string;
  conn_id: string;
  code?: number | null;
  reason: string;
}

export interface TrayActionEvent {
  action: "open_settings" | "open_plugins" | "open_file";
}

export interface OpenMediaEvent {
  path: string;
  start_time?: number;
  title?: string;
}
