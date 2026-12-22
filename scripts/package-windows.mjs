#!/usr/bin/env node
/**
 * LunaMPV Windows x64 Portable Release Packager.
 *
 * Works both natively on Windows (`--native` or auto-detected win32) and via
 * cross-compilation on macOS/Linux using `cargo xwin` (`x86_64-pc-windows-msvc`).
 *
 * Produces:
 *   - dist-release/LunaMPV-v{version}-windows-x64-portable.zip
 *   - dist-release/LunaMPV-v{version}-relay-windows-x64.zip (when relay exe exists)
 *   - dist-release/SHA256SUMS.txt
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

function parseArgs(argv) {
  const opts = {
    skipBuild: false,
    native: process.platform === "win32",
    outDir: path.join(ROOT, "dist-release"),
    version: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--skip-build") {
      opts.skipBuild = true;
    } else if (arg === "--native") {
      opts.native = true;
    } else if (arg === "--xwin") {
      opts.native = false;
    } else if (arg === "--out-dir" && argv[i + 1]) {
      opts.outDir = path.resolve(ROOT, argv[++i]);
    } else if (arg === "--version" && argv[i + 1]) {
      opts.version = argv[++i].replace(/^v/, "");
    }
  }
  return opts;
}

function readWorkspaceVersion() {
  const cargoToml = fs.readFileSync(path.join(ROOT, "Cargo.toml"), "utf8");
  const match = cargoToml.match(/^\s*version\s*=\s*"([^"]+)"/m);
  if (!match) {
    throw new Error("Could not parse workspace version from Cargo.toml");
  }
  const version = match[1];
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const tauriConf = JSON.parse(
    fs.readFileSync(path.join(ROOT, "src-tauri", "tauri.conf.json"), "utf8")
  );
  if (pkg.version !== version || tauriConf.version !== version) {
    throw new Error(
      `Version mismatch: Cargo.toml=${version}, package.json=${pkg.version}, tauri.conf.json=${tauriConf.version}`
    );
  }
  return version;
}

function run(cmd, args, options = {}) {
  console.log(`[package-windows] $ ${cmd} ${args.join(" ")}`);
  execFileSync(cmd, args, {
    cwd: ROOT,
    stdio: "inherit",
    ...options,
  });
}

function copyPluginsClean(srcDir, dstDir) {
  fs.rmSync(dstDir, { recursive: true, force: true });
  if (!fs.existsSync(srcDir)) {
    return;
  }
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name.endsWith(".test.mjs")) {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyPluginsClean(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function verifyPeBinary(filePath, minBytes) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Expected PE binary missing: ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  if (stat.size < minBytes) {
    throw new Error(`PE binary too small (${stat.size} bytes): ${filePath}`);
  }
  const fd = fs.openSync(filePath, "r");
  try {
    const header = Buffer.alloc(64);
    fs.readSync(fd, header, 0, 64, 0);
    if (header[0] !== 0x4d || header[1] !== 0x5a) {
      throw new Error(`Invalid DOS MZ magic in ${filePath}`);
    }
    const peOffset = header.readUInt32LE(0x3c);
    const peSig = Buffer.alloc(4);
    fs.readSync(fd, peSig, 0, 4, peOffset);
    if (peSig.toString("ascii") !== "PE\0\0") {
      throw new Error(`Invalid PE signature at offset 0x${peOffset.toString(16)} in ${filePath}`);
    }
  } finally {
    fs.closeSync(fd);
  }
  console.log(
    `[package-windows] Verified PE binary: ${path.basename(filePath)} (${(
      stat.size /
      (1024 * 1024)
    ).toFixed(2)} MB)`
  );
}

function createZipFromDir(stageDir, zipPath) {
  fs.rmSync(zipPath, { force: true });
  if (process.platform === "win32") {
    run("pwsh", [
      "-NoProfile",
      "-Command",
      `Compress-Archive -Path '${stageDir.replace(/'/g, "''")}\\*' -DestinationPath '${zipPath.replace(
        /'/g,
        "''"
      )}' -CompressionLevel Optimal -Force`,
    ]);
  } else {
    run("zip", ["-r", "-9", "-q", zipPath, "."], { cwd: stageDir });
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function writeConsolidatedChecksums(outDir) {
  const entries = fs
    .readdirSync(outDir)
    .filter(
      (name) =>
        name !== "SHA256SUMS.txt" &&
        (name.endsWith(".zip") ||
          name.endsWith(".dmg") ||
          name.endsWith(".tar.gz") ||
          name.endsWith(".exe"))
    )
    .sort();
  const lines = entries.map((name) => `${sha256File(path.join(outDir, name))}  ${name}`);
  const outPath = path.join(outDir, "SHA256SUMS.txt");
  fs.writeFileSync(outPath, `${lines.join("\n")}\n`, "utf8");
  console.log(`[package-windows] Updated ${path.relative(ROOT, outPath)}:`);
  for (const line of lines) {
    console.log(`  ${line}`);
  }
}

function resolveWindowsLibmpv() {
  const candidates = [
    process.env.LUNAMPV_WIN_LIBMPV_PATH,
    path.join(ROOT, "src-tauri", "runtime", "windows", "libmpv-2.dll"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    "libmpv-2.dll not found. Run scripts/fetch-win-libmpv.mjs or set LUNAMPV_WIN_LIBMPV_PATH."
  );
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const version = opts.version || readWorkspaceVersion();
  const tag = `v${version}`;

  if (!opts.skipBuild) {
    run(process.platform === "win32" ? "pnpm.cmd" : "pnpm", ["build"]);
    if (opts.native) {
      run(process.platform === "win32" ? "pnpm.cmd" : "pnpm", ["tauri", "build", "--no-bundle"]);
      run("cargo", ["build", "--release", "-p", "lunampv-relay"]);
    } else {
      run("cargo", [
        "xwin",
        "build",
        "--release",
        "--target",
        "x86_64-pc-windows-msvc",
        "-p",
        "lunampv",
        "-p",
        "lunampv-relay",
      ]);
    }
  }

  const exeCandidates = opts.native
    ? [
        path.join(ROOT, "target", "release", "lunampv.exe"),
        path.join(ROOT, "target", "x86_64-pc-windows-msvc", "release", "lunampv.exe"),
      ]
    : [
        path.join(ROOT, "target", "x86_64-pc-windows-msvc", "release", "lunampv.exe"),
        path.join(ROOT, "target", "release", "lunampv.exe"),
      ];
  const exePath = exeCandidates.find((p) => fs.existsSync(p));
  if (!exePath) {
    throw new Error(`lunampv.exe not found in: ${exeCandidates.join(", ")}`);
  }
  verifyPeBinary(exePath, 512 * 1024);

  const dllPath = resolveWindowsLibmpv();
  verifyPeBinary(dllPath, 1024 * 1024);

  fs.mkdirSync(opts.outDir, { recursive: true });
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "lunampv-win-stage-"));
  try {
    fs.copyFileSync(exePath, path.join(stageDir, "lunampv.exe"));
    fs.copyFileSync(dllPath, path.join(stageDir, "libmpv-2.dll"));
    copyPluginsClean(path.join(ROOT, "plugins"), path.join(stageDir, "plugins"));

    const shortcutSrc = path.join(ROOT, "scripts", "install-windows-shortcut.ps1");
    if (fs.existsSync(shortcutSrc)) {
      fs.copyFileSync(shortcutSrc, path.join(stageDir, "install-windows-shortcut.ps1"));
    }

    fs.writeFileSync(path.join(stageDir, "portable.json"), '{"portable":true}\n', "utf8");

    for (const doc of ["LICENSE", "THIRD_PARTY_NOTICES.md", "README.md", "README.zh-CN.md"]) {
      const src = path.join(ROOT, doc);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(stageDir, doc));
      }
    }

    const portableZip = path.join(opts.outDir, `LunaMPV-${tag}-windows-x64-portable.zip`);
    createZipFromDir(stageDir, portableZip);
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }

  // Package lunampv-relay.exe if available
  const relayCandidates = opts.native
    ? [
        path.join(ROOT, "target", "release", "lunampv-relay.exe"),
        path.join(ROOT, "target", "x86_64-pc-windows-msvc", "release", "lunampv-relay.exe"),
      ]
    : [
        path.join(ROOT, "target", "x86_64-pc-windows-msvc", "release", "lunampv-relay.exe"),
        path.join(ROOT, "target", "release", "lunampv-relay.exe"),
      ];
  const relayExe = relayCandidates.find((p) => fs.existsSync(p));
  if (relayExe) {
    verifyPeBinary(relayExe, 100 * 1024);
    const relayStage = fs.mkdtempSync(path.join(os.tmpdir(), "lunampv-relay-win-"));
    try {
      fs.copyFileSync(relayExe, path.join(relayStage, "lunampv-relay.exe"));
      for (const extra of ["LICENSE", "docs/relay-deployment.md"]) {
        const src = path.join(ROOT, extra);
        if (fs.existsSync(src)) {
          fs.copyFileSync(src, path.join(relayStage, path.basename(extra)));
        }
      }
      const relayZip = path.join(opts.outDir, `LunaMPV-${tag}-relay-windows-x64.zip`);
      createZipFromDir(relayStage, relayZip);
    } finally {
      fs.rmSync(relayStage, { recursive: true, force: true });
    }
  }

  writeConsolidatedChecksums(opts.outDir);

  for (const name of fs.readdirSync(opts.outDir).sort()) {
    const stat = fs.statSync(path.join(opts.outDir, name));
    console.log(`[package-windows] Artifact: ${name} (${(stat.size / (1024 * 1024)).toFixed(2)} MB)`);
  }
}

main();
