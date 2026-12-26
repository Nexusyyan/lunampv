//! Structured default keymap presets for IINA (modern) and PotPlayer styles.

use serde::{Deserialize, Serialize};
use std::str::FromStr;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum KeymapPreset {
    Iina,
    Potplayer,
}

impl KeymapPreset {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Iina => "iina",
            Self::Potplayer => "potplayer",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Iina => "Modern (IINA)",
            Self::Potplayer => "Classic (PotPlayer)",
        }
    }

    pub fn bindings(self) -> Vec<KeyBinding> {
        match self {
            Self::Iina => iina_bindings(),
            Self::Potplayer => potplayer_bindings(),
        }
    }
}

impl FromStr for KeymapPreset {
    type Err = ();

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "iina" => Ok(Self::Iina),
            "potplayer" => Ok(Self::Potplayer),
            _ => Err(()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeyBinding {
    pub action: String,
    pub keys: Vec<String>,
    pub category: String,
    pub description: String,
}

fn binding(action: &str, keys: &[&str], category: &str, description: &str) -> KeyBinding {
    KeyBinding {
        action: action.to_string(),
        keys: keys.iter().map(|k| (*k).to_string()).collect(),
        category: category.to_string(),
        description: description.to_string(),
    }
}

pub fn iina_bindings() -> Vec<KeyBinding> {
    vec![
        binding("toggle_pause", &["Space"], "playback", "Play or pause"),
        binding("seek_backward", &["ArrowLeft"], "seek", "Seek backward 5s"),
        binding("seek_forward", &["ArrowRight"], "seek", "Seek forward 5s"),
        binding(
            "seek_backward_fine",
            &["Shift+ArrowLeft"],
            "seek",
            "Seek backward 1s",
        ),
        binding(
            "seek_forward_fine",
            &["Shift+ArrowRight"],
            "seek",
            "Seek forward 1s",
        ),
        binding(
            "seek_keyframe_backward",
            &["Alt+ArrowLeft"],
            "seek",
            "Previous keyframe",
        ),
        binding(
            "seek_keyframe_forward",
            &["Alt+ArrowRight"],
            "seek",
            "Next keyframe",
        ),
        binding("frame_back_step", &[","], "seek", "Step backward one frame"),
        binding("frame_step", &["."], "seek", "Step forward one frame"),
        binding("volume_up", &["ArrowUp"], "audio", "Increase volume 5%"),
        binding("volume_down", &["ArrowDown"], "audio", "Decrease volume 5%"),
        binding("toggle_mute", &["M"], "audio", "Mute or unmute"),
        binding("toggle_fullscreen", &["F"], "video", "Toggle fullscreen"),
        binding("speed_down", &["["], "playback", "Decrease speed 0.1x"),
        binding("speed_up", &["]"], "playback", "Increase speed 0.1x"),
        binding("speed_reset", &["\\"], "playback", "Reset speed to 1.0x"),
        binding("screenshot", &["S"], "video", "Save screenshot"),
        binding("cycle_audio", &["A"], "audio", "Cycle audio track"),
        binding("cycle_subtitle", &["L"], "subtitle", "Cycle subtitle track"),
        binding(
            "sub_delay_down",
            &["Z"],
            "subtitle",
            "Decrease subtitle delay 0.1s",
        ),
        binding(
            "sub_delay_up",
            &["X"],
            "subtitle",
            "Increase subtitle delay 0.1s",
        ),
        binding("open_file", &["CmdOrCtrl+O"], "app", "Open media file"),
        binding("open_settings", &["CmdOrCtrl+,"], "app", "Open settings"),
        binding(
            "toggle_inspector",
            &["I"],
            "app",
            "Toggle inspector drawer",
        ),
        binding(
            "playlist_prev",
            &["CmdOrCtrl+ArrowLeft"],
            "playback",
            "Previous playlist item",
        ),
        binding(
            "playlist_next",
            &["CmdOrCtrl+ArrowRight"],
            "playback",
            "Next playlist item",
        ),
    ]
}

pub fn potplayer_bindings() -> Vec<KeyBinding> {
    vec![
        binding("toggle_pause", &["Space"], "playback", "Play or pause"),
        binding("seek_backward", &["ArrowLeft"], "seek", "Seek backward 5s"),
        binding("seek_forward", &["ArrowRight"], "seek", "Seek forward 5s"),
        binding(
            "seek_backward_long",
            &["Ctrl+ArrowLeft"],
            "seek",
            "Seek backward 30s",
        ),
        binding(
            "seek_forward_long",
            &["Ctrl+ArrowRight"],
            "seek",
            "Seek forward 30s",
        ),
        binding(
            "seek_keyframe_backward",
            &["Alt+ArrowLeft"],
            "seek",
            "Previous keyframe",
        ),
        binding(
            "seek_keyframe_forward",
            &["Alt+ArrowRight"],
            "seek",
            "Next keyframe",
        ),
        binding("frame_back_step", &["D"], "seek", "Step backward one frame"),
        binding("frame_step", &["F"], "seek", "Step forward one frame"),
        binding("volume_up", &["ArrowUp"], "audio", "Increase volume 5%"),
        binding("volume_down", &["ArrowDown"], "audio", "Decrease volume 5%"),
        binding("toggle_mute", &["M"], "audio", "Mute or unmute"),
        binding(
            "toggle_fullscreen",
            &["Enter"],
            "video",
            "Toggle fullscreen",
        ),
        binding("speed_down", &["X"], "playback", "Decrease speed 0.1x"),
        binding("speed_up", &["C"], "playback", "Increase speed 0.1x"),
        binding("speed_reset", &["Z"], "playback", "Reset speed to 1.0x"),
        binding("screenshot", &["Ctrl+E"], "video", "Save screenshot"),
        binding("cycle_audio", &["Alt+A"], "audio", "Cycle audio track"),
        binding(
            "cycle_subtitle",
            &["Alt+L"],
            "subtitle",
            "Cycle subtitle track",
        ),
        binding(
            "sub_delay_down",
            &[","],
            "subtitle",
            "Decrease subtitle delay 0.1s",
        ),
        binding(
            "sub_delay_up",
            &["."],
            "subtitle",
            "Increase subtitle delay 0.1s",
        ),
        binding("open_file", &["CmdOrCtrl+O"], "app", "Open media file"),
        binding(
            "open_settings",
            &["F5", "CmdOrCtrl+,"],
            "app",
            "Open settings",
        ),
        binding(
            "toggle_inspector",
            &["F6", "Tab"],
            "app",
            "Toggle inspector drawer",
        ),
        binding(
            "playlist_prev",
            &["PageUp"],
            "playback",
            "Previous playlist item",
        ),
        binding(
            "playlist_next",
            &["PageDown"],
            "playback",
            "Next playlist item",
        ),
    ]
}
