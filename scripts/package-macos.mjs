#!/usr/bin/env node
/**
 * LunaMPV macOS arm64 Release Packager.
 *
 * Builds (unless --skip-build) the Tauri v2 LunaMPV.app bundle and lunampv-relay
 * binary, bundles libmpv.2.dylib + first-party plugins, verifies dyld exports
 * (strictly _main only) and codesign integrity, and creates:
 *   - dist-release/LunaMPV-v{version}-macos-arm64.zip   (for in-app self-update)
 *   - dist-release/LunaMPV-v{version}-macos-arm64.dmg   (ULMO LZMA for manual install)
 *   - dist-release/LunaMPV-v{version}-relay-macos-arm64.tar.gz (when relay binary exists)
 *   - dist-release/SHA256SUMS.txt
 */

import { execFileSync, spawnSync } from "node:child_process";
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
    outDir: path.join(ROOT, "dist-release"),
    identity: process.env.LUNAMPV_CODESIGN_IDENTITY || "",
    version: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--skip-build") {
      opts.skipBuild = true;
    } else if (arg === "--out-dir" && argv[i + 1]) {
      opts.outDir = path.resolve(ROOT, argv[++i]);
    } else if (arg === "--identity" && argv[i + 1]) {
      opts.identity = argv[++i];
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
  console.log(`[package-macos] $ ${cmd} ${args.join(" ")}`);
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

function resolveLibmpvPath() {
  const candidates = [
    process.env.LUNAMPV_LIBMPV_PATH,
    path.join(ROOT, "src-tauri", "runtime", "macos", "libmpv.2.dylib"),
    "/opt/homebrew/lib/libmpv.2.dylib",
    "/usr/local/lib/libmpv.2.dylib",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    "libmpv.2.dylib not found. Run scripts/build-macos-libmpv.mjs or set LUNAMPV_LIBMPV_PATH."
  );
}

function ensureFrameworksRpath(binaryPath) {
  const loadCmds = execFileSync("otool", ["-l", binaryPath], { encoding: "utf8" });
  if (!loadCmds.includes("@executable_path/../Frameworks")) {
    run("install_name_tool", ["-add_rpath", "@executable_path/../Frameworks", binaryPath]);
  }
}

function verifyExportsOnlyMain(binaryPath) {
  const out = execFileSync("dyld_info", ["-exports", binaryPath], { encoding: "utf8" });
  const exported = [];
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/^\s*0x[0-9A-Fa-f]+\s+(\S+)/);
    if (m) {
      exported.push(m[1]);
    }
  }
  if (exported.length !== 1 || exported[0] !== "_main") {
    throw new Error(
      `Expected dyld_info -exports to contain ONLY _main, found: [${exported.join(", ")}]`
    );
  }
  console.log("[package-macos] Verified dyld_info -exports: [_main] only.");
}

function resolveSigningIdentity(explicitIdentity) {
  if (explicitIdentity) {
    console.log(`[package-macos] Using explicit signing identity: ${explicitIdentity}`);
    return explicitIdentity;
  }
  const probe = spawnSync("security", ["find-identity", "-v", "-p", "codesigning"], {
    encoding: "utf8",
  });
  const listing = probe.status === 0 ? probe.stdout : "";
  const identities = [];
  for (const line of listing.split(/\r?\n/)) {
    const m = line.match(/"([^"]+)"/);
    if (m) {
      identities.push(m[1]);
    }
  }

  const preferred = identities.find((id) => id.includes("Nexusyyan Open Source"));
  if (preferred) {
    console.log(`[package-macos] Selected preferred signing identity: ${preferred}`);
    return preferred;
  }
  const appleDev = identities.find((id) => id.startsWith("Apple Development"));
  if (appleDev) {
    console.log(`[package-macos] Nexusyyan Open Source cert absent; using: ${appleDev}`);
    return appleDev;
  }
  console.log("[package-macos] No codesigning certificate found; falling back to ad-hoc '-'.");
  return "-";
}

function createUlmoDmg(volname, srcDir, dmgPath) {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    fs.rmSync(dmgPath, { force: true });
    try {
      run("hdiutil", [
        "create",
        "-volname",
        volname,
        "-srcfolder",
        srcDir,
        "-ov",
        "-format",
        "ULMO",
        dmgPath,
      ]);
      return;
    } catch (err) {
      if (attempt === maxAttempts) throw err;
      console.warn(`[package-macos] hdiutil create attempt ${attempt} failed; retrying in 2s...`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
    }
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
  console.log(`[package-macos] Updated ${path.relative(ROOT, outPath)}:`);
  for (const line of lines) {
    console.log(`  ${line}`);
  }
}

function main() {
  if (process.platform !== "darwin") {
    throw new Error("scripts/package-macos.mjs must run on macOS.");
  }

  const opts = parseArgs(process.argv.slice(2));
  const version = opts.version || readWorkspaceVersion();
  const tag = `v${version}`;

  if (!opts.skipBuild) {
    run("pnpm", ["tauri", "build", "--bundles", "app"]);
    run("cargo", ["build", "--release", "-p", "lunampv-relay"]);
  }

  const appBundle = path.join(ROOT, "target", "release", "bundle", "macos", "LunaMPV.app");
  if (!fs.existsSync(appBundle)) {
    throw new Error(`Expected app bundle missing at ${appBundle}`);
  }

  const mainBin = path.join(appBundle, "Contents", "MacOS", "lunampv");
  if (!fs.existsSync(mainBin)) {
    throw new Error(`Expected main executable missing at ${mainBin}`);
  }

  // 1. Bundle libmpv.2.dylib into Contents/Frameworks/
  const libmpvSrc = resolveLibmpvPath();
  const frameworksDir = path.join(appBundle, "Contents", "Frameworks");
  const libmpvDst = path.join(frameworksDir, "libmpv.2.dylib");
  fs.mkdirSync(frameworksDir, { recursive: true });
  fs.copyFileSync(libmpvSrc, libmpvDst);
  fs.chmodSync(libmpvDst, 0o755);
  run("install_name_tool", ["-id", "@rpath/libmpv.2.dylib", libmpvDst]);
  ensureFrameworksRpath(mainBin);

  // 2. Bundle first-party plugins and legal notices into Contents/Resources/
  const resourcesDir = path.join(appBundle, "Contents", "Resources");
  fs.mkdirSync(resourcesDir, { recursive: true });
  copyPluginsClean(path.join(ROOT, "plugins"), path.join(resourcesDir, "plugins"));
  for (const doc of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) {
    const src = path.join(ROOT, doc);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(resourcesDir, doc));
    }
  }

  // 3. Verify Mach-O exports strictly contain _main only
  verifyExportsOnlyMain(mainBin);

  // 4. Sign dylib and bundle, then verify strictly
  const localSignScript = path.join(ROOT, "scripts", "sign_macos_local.sh");
  const defaultP12 = path.join(
    os.homedir(),
    ".config",
    "nexusyyan-codesign",
    "nexusyyan-codesign.p12",
  );
  if (!opts.identity && fs.existsSync(defaultP12) && fs.existsSync(localSignScript)) {
    run("bash", [localSignScript, appBundle]);
  } else {
    const identity = resolveSigningIdentity(opts.identity);
    const entitlementsPath = path.join(ROOT, "src-tauri", "Entitlements.plist");
    run("codesign", ["--force", "--sign", identity, libmpvDst]);
    const appSignArgs = ["--force"];
    if (fs.existsSync(entitlementsPath)) {
      appSignArgs.push("--entitlements", entitlementsPath);
    }
    appSignArgs.push("--sign", identity, appBundle);
    run("codesign", appSignArgs);
    run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", appBundle]);
  }

  // 5. Create ZIP (for in-app self-update) and ULMO DMG (for manual install)
  fs.mkdirSync(opts.outDir, { recursive: true });
  const zipPath = path.join(opts.outDir, `LunaMPV-${tag}-macos-arm64.zip`);
  const dmgPath = path.join(opts.outDir, `LunaMPV-${tag}-macos-arm64.dmg`);
  fs.rmSync(zipPath, { force: true });
  fs.rmSync(dmgPath, { force: true });

  run("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", appBundle, zipPath]);

  const tmpStage = fs.mkdtempSync(path.join(os.tmpdir(), "lunampv-dmg-"));
  try {
    const stagedApp = path.join(tmpStage, "LunaMPV.app");
    run("ditto", [appBundle, stagedApp]);
    fs.symlinkSync("/Applications", path.join(tmpStage, "Applications"));
    createUlmoDmg("LunaMPV", tmpStage, dmgPath);
  } finally {
    fs.rmSync(tmpStage, { recursive: true, force: true });
  }

  // 6. Package lunampv-relay binary if available
  const relayBin = path.join(ROOT, "target", "release", "lunampv-relay");
  if (fs.existsSync(relayBin)) {
    const relayTar = path.join(opts.outDir, `LunaMPV-${tag}-relay-macos-arm64.tar.gz`);
    const relayStage = fs.mkdtempSync(path.join(os.tmpdir(), "lunampv-relay-"));
    try {
      fs.copyFileSync(relayBin, path.join(relayStage, "lunampv-relay"));
      fs.chmodSync(path.join(relayStage, "lunampv-relay"), 0o755);
      for (const extra of ["LICENSE", "docs/relay-deployment.md"]) {
        const src = path.join(ROOT, extra);
        if (fs.existsSync(src)) {
          fs.copyFileSync(src, path.join(relayStage, path.basename(extra)));
        }
      }
      run("tar", ["-czf", relayTar, "-C", relayStage, "."]);
    } finally {
      fs.rmSync(relayStage, { recursive: true, force: true });
    }
  }

  writeConsolidatedChecksums(opts.outDir);

  for (const name of fs.readdirSync(opts.outDir).sort()) {
    const stat = fs.statSync(path.join(opts.outDir, name));
    console.log(`[package-macos] Artifact: ${name} (${(stat.size / (1024 * 1024)).toFixed(2)} MB)`);
  }
}

main();
