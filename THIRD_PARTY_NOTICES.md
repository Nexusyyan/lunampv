# Third-Party Notices

LunaMPV is licensed under the GNU General Public License v3.0 (GPL-3.0; see `LICENSE`).
LunaMPV dynamically loads `libmpv` at runtime via `libloading` and integrates the following open-source components.

## Runtime Media Engine

- **mpv / libmpv** (`https://github.com/mpv-player/mpv`)
  - License: GPL-2.0-or-later / LGPL-2.1-or-later (depending on build configuration; LunaMPV bundles GPL-enabled builds for full codec and filter support).
  - macOS custom builds include upstream PR #19011 (`mac/vulkan: support --wid embedding in an NSView`) and macOS VapourSynth R82 auto-discovery.
- **FFmpeg** (`https://ffmpeg.org`) - LGPL-2.1-or-later / GPL-2.0-or-later.
- **libplacebo** (`https://code.videolan.org/videolan/libplacebo`) - LGPL-2.1-or-later.
- **MoltenVK** (`https://github.com/KhronosGroup/MoltenVK`) - Apache-2.0 (macOS Vulkan-to-Metal translation).
- **zhongfly/mpv-winbuild** (`https://github.com/zhongfly/mpv-winbuild`) - MIT build scripts providing prebuilt Windows `libmpv-2.dll` artifacts.

## Application Framework & UI

- **Tauri v2** (`https://github.com/tauri-apps/tauri`) - MIT OR Apache-2.0.
- **React** (`https://github.com/facebook/react`) - MIT.
- **Tailwind CSS** (`https://github.com/tailwindlabs/tailwindcss`) - MIT.
- **shadcn/ui** (`https://github.com/shadcn-ui/ui`) - MIT.
- **Lucide Icons** (`https://github.com/lucide-icons/lucide`) - ISC.
