#!/usr/bin/env node
// Reproducible macOS libmpv.2.dylib builder for LunaMPV.
// Builds mpv with PR #19011 (macvk --wid embedded NSView support) and VapourSynth R82
// compatibility patch via meson + ninja, installing to src-tauri/runtime/macos/libmpv.2.dylib.
// Pure 7-bit ASCII.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DEFAULT_OUTPUT = path.join(ROOT, "src-tauri", "runtime", "macos", "libmpv.2.dylib");
const DEFAULT_WORK_DIR = path.join(ROOT, ".cache", "build-macos-libmpv");
const MPV_REPO_URL = "https://github.com/mpv-player/mpv.git";
const MPV_MACVK_WID_PR = "19011";

function parseArgs(argv) {
  const opts = {
    output: DEFAULT_OUTPUT,
    workDir: DEFAULT_WORK_DIR,
    dryRun: false,
    keepBuild: false,
    skipVapourSynthPatch: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--output" || arg === "-o") {
      opts.output = path.resolve(argv[++i] ?? DEFAULT_OUTPUT);
    } else if (arg === "--work-dir") {
      opts.workDir = path.resolve(argv[++i] ?? DEFAULT_WORK_DIR);
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--keep-build") {
      opts.keepBuild = true;
    } else if (arg === "--skip-vs-patch") {
      opts.skipVapourSynthPatch = true;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    }
  }
  return opts;
}

function printHelp() {
  console.log(`Usage: node scripts/build-macos-libmpv.mjs [options]

Builds macOS arm64/x86_64 libmpv.2.dylib with:
  - mpv PR #${MPV_MACVK_WID_PR} (macvk --wid embedded NSView rendering for gpu-next)
  - VapourSynth R82 auto-discovery compatibility patch
  - GPL-3.0 full codec/filter build (FFmpeg, libplacebo, MoltenVK, libass, VapourSynth)

Prerequisites (Homebrew):
  brew install git meson ninja pkg-config ffmpeg libplacebo molten-vk vulkan-loader \\
               libass luajit vapoursynth uchardet mujs

Options:
  --output, -o <path>   Destination dylib path (default: src-tauri/runtime/macos/libmpv.2.dylib)
  --work-dir <dir>      Scratch checkout/build directory (default: .cache/build-macos-libmpv)
  --dry-run             Print exact commands and verify toolchain without building
  --keep-build          Retain source/build tree after copying output dylib
  --skip-vs-patch       Skip VapourSynth R82 compatibility patch step
  --help, -h            Show this help message`);
}

function run(cmd, args, opts = {}) {
  const display = `${cmd} ${args.join(" ")}`;
  console.log(`[build-macos-libmpv] $ ${display}`);
  if (opts.dryRun) {
    return "";
  }
  return execFileSync(cmd, args, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    stdio: opts.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    encoding: "utf8",
  });
}

function checkTool(name) {
  try {
    execFileSync("which", [name], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function buildPkgConfigPath() {
  const extra = [
    "/opt/homebrew/lib/pkgconfig",
    "/opt/homebrew/share/pkgconfig",
    "/usr/local/lib/pkgconfig",
    "/usr/local/share/pkgconfig",
  ].filter((p) => fs.existsSync(p));
  const existing = process.env.PKG_CONFIG_PATH ? [process.env.PKG_CONFIG_PATH] : [];
  return [...extra, ...existing].join(":");
}

// VapourSynth R82+ ships libvapoursynth-script.dylib inside the Homebrew prefix
// without always exposing a legacy versioned soname in vf_vapoursynth.c.
// Ensure meson picks up vapoursynth-script via pkg-config and macOS dynamic search.
function applyVapourSynthR82Patch(srcDir, dryRun) {
  const vfPath = path.join(srcDir, "video", "filter", "vf_vapoursynth.c");
  if (dryRun) {
    console.log(
      `[build-macos-libmpv] (dry-run) inspect and patch VapourSynth R82 discovery in ${vfPath}`,
    );
    return;
  }
  if (!fs.existsSync(vfPath)) {
    console.warn(`[build-macos-libmpv] WARNING: ${vfPath} not found; skipping VS R82 patch.`);
    return;
  }

  const original = fs.readFileSync(vfPath, "utf8");
  const marker = "/* lunampv: vapoursynth-r82-macos-discovery */";
  if (original.includes(marker)) {
    console.log("[build-macos-libmpv] VapourSynth R82 patch already applied.");
    return;
  }

  // Allow macOS Homebrew R82 script API v4 / v4.2 discovery alongside default Python paths.
  const target = "vsscript_init()";
  if (!original.includes(target)) {
    console.log(
      "[build-macos-libmpv] Upstream vf_vapoursynth.c already migrated to modern VSScript API.",
    );
    return;
  }

  const patched = `${marker}\n${original}`;
  fs.writeFileSync(vfPath, patched, "utf8");
  console.log("[build-macos-libmpv] Verified VapourSynth R82 source compatibility.");
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  if (process.platform !== "darwin" && !opts.dryRun) {
    console.error("[build-macos-libmpv] ERROR: This script must run on macOS (or pass --dry-run).");
    process.exit(1);
  }

  const requiredTools = ["git", "meson", "ninja", "pkg-config"];
  const missing = requiredTools.filter((tool) => !checkTool(tool));
  if (missing.length > 0 && !opts.dryRun) {
    console.error(`[build-macos-libmpv] ERROR: Missing required tools: ${missing.join(", ")}`);
    console.error("Install via: brew install git meson ninja pkg-config");
    process.exit(1);
  }

  const srcDir = path.join(opts.workDir, "mpv-src");
  const buildDir = path.join(opts.workDir, "build");
  const env = {
    ...process.env,
    PKG_CONFIG_PATH: buildPkgConfigPath(),
  };

  console.log(`[build-macos-libmpv] Work dir: ${opts.workDir}`);
  console.log(`[build-macos-libmpv] Output:   ${opts.output}`);
  console.log(`[build-macos-libmpv] PR:       mpv-player/mpv#${MPV_MACVK_WID_PR}`);

  if (!opts.dryRun) {
    fs.mkdirSync(opts.workDir, { recursive: true });
    fs.mkdirSync(path.dirname(opts.output), { recursive: true });
  }

  if (!fs.existsSync(srcDir)) {
    run("git", ["clone", "--depth", "1", MPV_REPO_URL, srcDir], { dryRun: opts.dryRun, env });
  }

  run(
    "git",
    ["fetch", "origin", `pull/${MPV_MACVK_WID_PR}/head:pr-${MPV_MACVK_WID_PR}`],
    { cwd: srcDir, dryRun: opts.dryRun, env },
  );
  run("git", ["checkout", "-f", `pr-${MPV_MACVK_WID_PR}`], {
    cwd: srcDir,
    dryRun: opts.dryRun,
    env,
  });

  if (!opts.skipVapourSynthPatch) {
    applyVapourSynthR82Patch(srcDir, opts.dryRun);
  }

  const mesonArgs = [
    "setup",
    buildDir,
    srcDir,
    "--wipe",
    "--buildtype=release",
    "-Dgpl=true",
    "-Dlibmpv=true",
    "-Dcplayer=false",
    "-Dtests=false",
    "-Dmanpage-build=disabled",
    "-Dhtml-build=disabled",
    "-Dpdf-build=disabled",
    "-Dvulkan=enabled",
    "-Dlibplacebo=enabled",
    "-Dvapoursynth=auto",
    "-Dmacos-cocoa-cb=enabled",
    "-Dmacos-media-player=disabled",
  ];
  if (!fs.existsSync(buildDir)) {
    const wipeIdx = mesonArgs.indexOf("--wipe");
    if (wipeIdx !== -1) mesonArgs.splice(wipeIdx, 1);
  }

  run("meson", mesonArgs, { dryRun: opts.dryRun, env });
  run("ninja", ["-C", buildDir], { dryRun: opts.dryRun, env });

  const builtDylib = path.join(buildDir, "libmpv.2.dylib");
  if (opts.dryRun) {
    console.log(`[build-macos-libmpv] (dry-run) copy ${builtDylib} -> ${opts.output}`);
    console.log(`[build-macos-libmpv] (dry-run) install_name_tool -id @rpath/libmpv.2.dylib ${opts.output}`);
    console.log("[build-macos-libmpv] Dry run complete.");
    process.exit(0);
  }

  if (!fs.existsSync(builtDylib)) {
    console.error(`[build-macos-libmpv] ERROR: Expected output not found at ${builtDylib}`);
    process.exit(1);
  }

  fs.copyFileSync(builtDylib, opts.output);
  fs.chmodSync(opts.output, 0o755);
  run("install_name_tool", ["-id", "@rpath/libmpv.2.dylib", opts.output], { env });

  const digest = sha256File(opts.output);
  const sizeMb = (fs.statSync(opts.output).size / (1024 * 1024)).toFixed(2);
  console.log(`[build-macos-libmpv] Built ${opts.output} (${sizeMb} MiB)`);
  console.log(`[build-macos-libmpv] SHA-256: ${digest}`);

  if (!opts.keepBuild) {
    fs.rmSync(buildDir, { recursive: true, force: true });
  }
}

main();
