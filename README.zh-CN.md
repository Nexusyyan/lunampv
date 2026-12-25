<div align="center">

<img src="assets/social-preview.png" alt="LunaMPV - Silver Nocturne 跨平台桌面视频播放器" width="100%" />

# LunaMPV

**基于 Rust、Tauri v2 与原生 `libmpv`（`gpu-next`）构建的轻量极简跨平台桌面视频播放器，内置声明式 JS/TS 插件架构。**

[English](README.md) | [简体中文](README.zh-CN.md) | [设计规范](DESIGN.md) | [插件 SDK](docs/plugin-sdk.md) | [联机中继部署](docs/relay-deployment.md)

![License](https://img.shields.io/badge/license-GPL--3.0-111827?style=flat-square)
![Platforms](https://img.shields.io/badge/platform-macOS%20arm64%20%7C%20Windows%20x64-111827?style=flat-square)
![Stack](https://img.shields.io/badge/stack-Rust%20%2B%20Tauri%20v2%20%2B%20libmpv-111827?style=flat-square)
![CI](https://img.shields.io/github/actions/workflow/status/Nexusyyan/lunampv/ci.yml?branch=main&style=flat-square&label=CI&color=111827)
![Release](https://img.shields.io/github/v/release/Nexusyyan/lunampv?style=flat-square&label=release&color=111827)

</div>

---

## 核心特性

- **原生 `libmpv`（`gpu-next`）零拷贝渲染**：通过 `libloading` 动态加载 `libmpv` 并运行在独立非阻塞工作线程中（macOS arm64 原生 `macvk` Vulkan-over-Metal 嵌入渲染；Windows 11 x64 默认 Single-HWND 方案并提供 Owned-HUD 回退模式）。
- **Silver Nocturne 双模式视觉体系**：播放界面采用无边框悬浮月光玻璃胶囊 HUD 与 `300px` 侧边抽屉，静止时自动隐去；启动页、设置中心与 `308px` 自定义系统托盘 / macOS 菜单栏迷你控制器完整支持浅色与深色双主题，启动零白屏闪烁。
- **完整核心播放能力**：硬件解码（`videotoolbox-copy` / `d3d11va-copy`）、进度条悬停实时缩略图预览、多音轨/字幕快速切换、外部 `.srt`/`.ass`/`.vtt` 字幕拖放、字幕延迟与缩放调节、章节跳转、断点续播记录、播放列表、截图与中英双语即时切换。
- **双快捷键预设**：内置 **Modern / IINA** 与 **PotPlayer** 两套完整快捷键方案，可在设置中一键切换。
- **声明式 JS/TS 插件 SDK v1**：提供细粒度权限管控（`mpv`、`ws`、`http-range-share`、`keychain`、`subprocess`、`storage`、`http-fetch`、`fs-read-shaders`）与 5 类标准 UI 插槽（`hud-overlay`、`inspector-tab`、`empty-state-action`、`toolbar-action`、`settings-tab`），支持 ZIP 与目录安装。
- **内置应用内自更新**：自动检测 GitHub Releases（支持代理回退通道），严格校验 `SHA256SUMS.txt` 与 Mach-O / PE 文件头，支持原子替换并在异常时自动回滚。

## 内置官方插件

| 插件 | 所需权限 | 主要功能 |
| --- | --- | --- |
| **`quality-lab`（画质实验室）** | `mpv`、`storage`、`fs-read-shaders` | 内置 Anime4K / ArtCNN / KrigBilateral / CAS 等 GLSL 超分着色器预设与自定义着色器链，附带 VapourSynth MVTools 60fps / 屏幕刷新率补帧模板、实时丢帧遥测与 15 秒基准测试。 |
| **`watch-together`（一起看）** | `mpv`、`ws`、`http-range-share`、`storage` | 搭配轻量自托管 `lunampv-relay` WebSocket 房间服务，支持本地零拷贝 HTTP Range 共享视频文件（适配局域网及 Tailscale/NetBird/WireGuard 组网），具备 RTT 时钟补偿同步、房主移交、聊天与悬浮表情反应。 |
| **`online-danmaku`（在线流与弹幕）** | `mpv`、`subprocess`、`keychain`、`http-fetch`、`storage` | 通过 `yt-dlp` 解析在线高清视频与音频流，内置 60fps HTML5 Canvas 弹幕引擎（支持本地及 Bilibili XML 弹幕、防重叠轨道与关键词屏蔽），并提供基于系统钥匙串 / 凭据管理器的 Bilibili 扫码登录。 |

## 架构总览

```text
lunampv/
├── crates/
│   ├── lunampv-core/       # 设置、快捷键预设、播放历史、断点续播与播放列表持久化
│   ├── lunampv-mpv/        # libmpv 动态加载 FFI、独立工作线程与非阻塞遥测缓存
│   ├── lunampv-plugin/     # 插件清单注册、权限代理、HTTP Range 共享、WebSocket 与钥匙串桥接
│   ├── lunampv-updater/    # GitHub Releases 检查、SHA256 校验与原子替换/回滚更新器
│   └── lunampv-relay/      # 独立轻量 Watch Together WebSocket 房间中继服务端
├── src-tauri/              # Tauri v2 原生宿主、macOS/Windows 视频层集成与 308px 托盘弹窗
├── src/                    # React 19 + TypeScript + Tailwind v4 界面与插件运行时
├── plugins/                # 内置三款官方一等插件（quality-lab / watch-together / online-danmaku）
├── scripts/                # 图标生成、libmpv 构建/拉取脚本与双平台打包脚本
└── docs/                   # 插件 SDK 规范与 Watch Together 中继部署指南
```

## 下载与自更新

前往 [GitHub Releases](https://github.com/Nexusyyan/lunampv/releases) 下载对应平台发行包：

- **macOS（Apple Silicon `arm64`）**：
  - `LunaMPV-vX.Y.Z-macos-arm64.dmg` — 首次安装推荐，打开后将 `LunaMPV.app` 拖入 `/Applications`。
  - `LunaMPV-vX.Y.Z-macos-arm64.zip` — 供应用内自动更新原子替换使用（需从 `/Applications` 等可写目录运行）。
- **Windows（`x64` 绿色便携版）**：
  - `LunaMPV-vX.Y.Z-windows-x64-portable.zip` — 解压即用（包含 `lunampv.exe`、`libmpv-2.dll`、`plugins/`、`portable.json` 与 `install-windows-shortcut.ps1`）。运行 `install-windows-shortcut.ps1` 可一键创建开始菜单快捷方式以便启动器索引。
- **一起看中继服务端（`lunampv-relay`）**：
  - `LunaMPV-vX.Y.Z-relay-macos-arm64.tar.gz` / `LunaMPV-vX.Y.Z-relay-windows-x64.zip`。
- **校验与更新**：所有压缩包均可对照同版本 `SHA256SUMS.txt` 校验；已安装用户可在应用内 **设置 -> 更新与关于** 一键检查并升级。

## 浏览器书签唤起（`lunampv://` 协议）

LunaMPV 在 macOS（`CFBundleURLTypes`）与 Windows（`HKCU\Software\Classes\lunampv` + 单实例窗口转发）均注册了 `lunampv://` 自定义协议，可从任意浏览器页面一键唤起播放（自动触发 `online-danmaku` 插件解析 B 站 / YouTube 网页流与弹幕）：

```javascript
javascript:location.href='lunampv://weblink?url='+encodeURIComponent(location.href)
```

也可直接在应用内 **设置 -> 常规 -> 浏览器书签唤起** 一键复制脚本后添加到浏览器书签栏。兼容 `lunampv://weblink?url=...`、`lunampv://open?url=...`、`lunampv://play?url=...`（可选 `&start=<秒>&title=<标题>`），出于安全考虑仅放行 `http`/`https`/`rtsp`/`rtmp`/`mms` 网络流协议。

## 快捷键预设

| 操作 | Modern / IINA（默认） | PotPlayer |
| --- | --- | --- |
| 播放 / 暂停 | `Space` | `Space` |
| 快退 / 快进 5 秒 | `Left` / `Right` | `Left` / `Right` |
| 微调快退 / 快进 1 秒 | `Shift+Left` / `Shift+Right` | `Shift+Left` / `Shift+Right` |
| 音量增减 | `Up` / `Down` | `Up` / `Down` |
| 静音 | `M` | `M` |
| 全屏切换 | `F` | `Enter` / `F` |
| 播放倍速 | `[` / `]` | `X` / `C`（`Z` 重置） |
| 字幕延迟 | `Z` / `X` | `<` / `>` |
| 切换音轨 / 字幕轨 | `A` / `L` | `Alt+A` / `Alt+H` |
| 截图 | `S` | `Ctrl+E` |
| 侧边抽屉面板 | `I` | `Tab` |

## AI 集成

LunaMPV 采用单二进制三端架构，在桌面 GUI 之外内置结构化 **CLI（`--json`）** 与官方 `rmcp` **MCP 服务端（`lunampv mcp`）**，支持 `--profile <DIR>` / `LUNAMPV_PROFILE` 完全隔离数据与日志，并输出按日轮转、自动脱敏的 JSONL 结构化日志（`<profile>/logs/app.jsonl.YYYY-MM-DD`，支持 `LUNAMPV_LOG` 级别过滤）。

### CLI（`--json`）

所有子命令均在 stdout 输出单条 JSON 信封（`{"ok":true,"data":...}` 或 `{"ok":false,"error":{"code","message","hint"}}`，退出码 `0` 成功 / `1` 领域错误 / `2` 参数错误）：

```bash
# 诊断、状态快照、日志与脱敏排障包（自动化测试建议使用独立 --profile）
lunampv --profile /tmp/lunampv-test doctor --json
lunampv --profile /tmp/lunampv-test status --json
lunampv --profile /tmp/lunampv-test logs --lines 50 --json
lunampv --profile /tmp/lunampv-test debug-bundle --out /tmp/lunampv-debug.zip --json

# 设置、历史记录、播放列表、插件与画质实验室查询/安全变更
lunampv settings get --json
lunampv settings set --theme dark --dry-run --json
lunampv history list --limit 10 --json
lunampv playlist get --json
lunampv plugins list --json
lunampv quality-lab shaders --json
```

### MCP 服务端（`lunampv mcp`）

内置 stdio JSON-RPC MCP 服务端（`lunampv mcp`），暴露 15 个带标准注解的工具（`doctor`、`status`、`tail_logs`、`create_debug_bundle`、`get_settings`、`update_settings`、`list_history`、`clear_history`、`get_playlist`、`add_playlist_items`、`clear_playlist`、`list_plugins`、`set_plugin_enabled`、`uninstall_plugin`、`list_quality_shaders`）；写操作支持 `dry_run` 预览，破坏性操作强制要求 `confirm: true`。

一键打印当前可执行路径对应的客户端配置：

```bash
lunampv mcp --print-config
```

**Antigravity（`~/.gemini/config/mcp_config.json`）与 Claude Code（`.mcp.json`）**：

```json
{
  "mcpServers": {
    "lunampv": {
      "command": "/Applications/LunaMPV.app/Contents/MacOS/lunampv",
      "args": ["mcp"]
    }
  }
}
```

**Claude Code CLI**：

```bash
claude mcp add lunampv -- /Applications/LunaMPV.app/Contents/MacOS/lunampv mcp
```

**Codex（`~/.codex/config.toml`）**：

```toml
[mcp_servers.lunampv]
command = "/Applications/LunaMPV.app/Contents/MacOS/lunampv"
args = ["mcp"]
```

## 本地开发与源码构建

### 环境依赖

- **Rust**（stable，edition 2024）+ **Node.js 22+** + **pnpm 10+**
- **macOS**：运行 `node scripts/build-macos-libmpv.mjs` 准备支持 `macvk --wid` 的 `libmpv.2.dylib`
- **Windows**：运行 `node scripts/fetch-win-libmpv.mjs` 获取 `libmpv-2.dll` 至 `src-tauri/runtime/windows/`

### 常用命令

```bash
# 安装前端依赖
pnpm install

# 全套质量检查（ASCII 审计、DESIGN.md 校验、前端/插件/Rust 测试与 Clippy）
node scripts/check_ascii.mjs --root "."
pnpm design:lint
pnpm typecheck && pnpm test && pnpm build
node --test plugins/**/*.test.mjs
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

# 启动桌面开发模式
pnpm tauri dev

# 构建正式发布包至 dist-release/
node scripts/package-macos.mjs
node scripts/package-windows.mjs
```

## 开源协议

LunaMPV 基于 **GNU General Public License v3.0（GPL-3.0-only）** 开源发布，详见 [LICENSE](LICENSE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
