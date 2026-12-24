#!/usr/bin/env node
// Reproducible Windows x64 libmpv-2.dll fetcher for LunaMPV.
// Downloads the latest zhongfly/mpv-winbuild x86_64-v3 dev .7z archive,
// extracts libmpv-2.dll using bsdtar, verifies PE header, and logs SHA-256.
// Pure 7-bit ASCII.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DEFAULT_OUTPUT = path.join(ROOT, "src-tauri", "runtime", "windows", "libmpv-2.dll");
const CACHE_DIR = path.join(ROOT, ".cache", "win-libmpv");
const REPO = "zhongfly/mpv-winbuild";
const ASSET_PATTERN = /^mpv-dev-x86_64-v3-.*\.7z$/i;
const FALLBACK_ASSET_PATTERN = /^mpv-dev-x86_64-.*\.7z$/i;

function parseArgs(argv) {
  const opts = {
    output: DEFAULT_OUTPUT,
    tag: "latest",
    mirror: process.env.LUNAMPV_GITHUB_MIRROR ?? "",
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--output" || arg === "-o") {
      opts.output = path.resolve(argv[++i] ?? DEFAULT_OUTPUT);
    } else if (arg === "--tag") {
      opts.tag = argv[++i] ?? "latest";
    } else if (arg === "--mirror") {
      opts.mirror = argv[++i] ?? "";
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    }
  }
  return opts;
}

function printHelp() {
  console.log(`Usage: node scripts/fetch-win-libmpv.mjs [options]

Fetches prebuilt Windows x64 libmpv-2.dll from ${REPO} (x86_64-v3 dev .7z),
extracts it via bsdtar, validates the PE MZ signature, and logs its SHA-256 digest.

Options:
  --output, -o <path>   Destination DLL path (default: src-tauri/runtime/windows/libmpv-2.dll)
  --tag <release-tag>   GitHub release tag or "latest" (default: latest)
  --mirror <prefix>     Optional download proxy prefix (or set LUNAMPV_GITHUB_MIRROR)
  --dry-run             Query release metadata and print planned steps without downloading
  --help, -h            Show this help message`);
}

function resolveBsdtar() {
  const candidates = process.platform === "win32" ? ["tar.exe", "bsdtar.exe"] : ["bsdtar", "tar"];
  for (const bin of candidates) {
    try {
      const out = execFileSync(bin, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      if (out.toLowerCase().includes("libarchive") || out.toLowerCase().includes("bsdtar")) {
        return bin;
      }
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.alloc(1024 * 1024);
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function verifyPeHeader(filePath) {
  const fd = fs.openSync(filePath, "r");
  const magic = Buffer.alloc(2);
  try {
    fs.readSync(fd, magic, 0, 2, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (magic[0] !== 0x4d || magic[1] !== 0x5a) {
    throw new Error(`Invalid PE header in ${filePath}: expected MZ (4D 5A), got ${magic.toString("hex")}`);
  }
}

const API_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;

async function fetchRelease(tag) {
  const apiUrl =
    tag === "latest"
      ? `https://api.github.com/repos/${REPO}/releases/latest`
      : `https://api.github.com/repos/${REPO}/releases/tags/${encodeURIComponent(tag)}`;

  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "LunaMPV-fetch-win-libmpv/0.1",
  };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }

  const res = await fetch(apiUrl, { headers, signal: AbortSignal.timeout(API_TIMEOUT_MS) });
  if (!res.ok) {
    throw new Error(`GitHub API request failed (${res.status}) for ${apiUrl}`);
  }
  return res.json();
}

function selectAsset(assets) {
  if (!Array.isArray(assets)) return null;
  return (
    assets.find((a) => ASSET_PATTERN.test(a.name)) ??
    assets.find((a) => FALLBACK_ASSET_PATTERN.test(a.name)) ??
    null
  );
}

async function downloadFile(url, destPath) {
  const res = await fetch(url, {
    headers: { "User-Agent": "LunaMPV-fetch-win-libmpv/0.1" },
    redirect: "follow",
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!res.ok || !res.body) {
    throw new Error(`Download failed (${res.status}) for ${url}`);
  }

  const tmpPath = `${destPath}.part`;
  const writer = fs.createWriteStream(tmpPath);
  const reader = res.body.getReader();

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!writer.write(Buffer.from(value))) {
        await new Promise((resolve) => writer.once("drain", resolve));
      }
    }
    await new Promise((resolve, reject) => {
      writer.end((err) => (err ? reject(err) : resolve()));
    });
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    writer.destroy();
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

function extractLibmpvDll(bsdtarBin, archivePath, extractDir) {
  const listOut = execFileSync(bsdtarBin, ["-tf", archivePath], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const entries = listOut
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const dllEntry = entries.find((entry) => /(^|[\\/])libmpv-2\.dll$/i.test(entry));
  if (!dllEntry) {
    throw new Error(`libmpv-2.dll not found inside archive ${archivePath}`);
  }

  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.mkdirSync(extractDir, { recursive: true });
  execFileSync(bsdtarBin, ["-xf", archivePath, "-C", extractDir, dllEntry], {
    stdio: "inherit",
  });

  const extractedPath = path.join(extractDir, dllEntry);
  if (!fs.existsSync(extractedPath)) {
    throw new Error(`Expected extracted DLL missing at ${extractedPath}`);
  }
  return extractedPath;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const bsdtarBin = resolveBsdtar();
  if (!bsdtarBin && !opts.dryRun) {
    console.error("[fetch-win-libmpv] ERROR: bsdtar (libarchive) is required to extract .7z archives.");
    process.exit(1);
  }

  console.log(`[fetch-win-libmpv] Repository: ${REPO} (${opts.tag})`);
  console.log(`[fetch-win-libmpv] Output:     ${opts.output}`);
  console.log(`[fetch-win-libmpv] Extractor:  ${bsdtarBin ?? "(not checked in dry-run)"}`);

  if (opts.dryRun) {
    console.log("[fetch-win-libmpv] Dry run: would query GitHub release, download x86_64-v3 dev .7z, extract libmpv-2.dll, and log SHA-256.");
    process.exit(0);
  }

  const release = await fetchRelease(opts.tag);
  const asset = selectAsset(release.assets);
  if (!asset) {
    throw new Error(`No matching x86_64-v3 dev .7z asset found in release ${release.tag_name}`);
  }

  const rawUrl = asset.browser_download_url;
  const downloadUrl = opts.mirror ? `${opts.mirror.replace(/\/$/, "")}/${rawUrl}` : rawUrl;
  console.log(`[fetch-win-libmpv] Selected:   ${asset.name} (release ${release.tag_name})`);
  console.log(`[fetch-win-libmpv] URL:        ${downloadUrl}`);

  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.mkdirSync(path.dirname(opts.output), { recursive: true });

  const archivePath = path.join(CACHE_DIR, asset.name);
  if (!fs.existsSync(archivePath)) {
    console.log(`[fetch-win-libmpv] Downloading to ${archivePath}...`);
    await downloadFile(downloadUrl, archivePath);
  } else {
    console.log(`[fetch-win-libmpv] Using cached archive ${archivePath}`);
  }

  const extractDir = path.join(CACHE_DIR, "extracted");
  const extractedDll = extractLibmpvDll(bsdtarBin, archivePath, extractDir);
  verifyPeHeader(extractedDll);
  fs.copyFileSync(extractedDll, opts.output);

  const digest = sha256File(opts.output);
  const sizeMb = (fs.statSync(opts.output).size / (1024 * 1024)).toFixed(2);
  console.log(`[fetch-win-libmpv] Installed ${opts.output} (${sizeMb} MiB)`);
  console.log(`[fetch-win-libmpv] SHA-256:  ${digest}`);
}

main().catch((err) => {
  console.error(`[fetch-win-libmpv] ERROR: ${err.message}`);
  process.exit(1);
});
