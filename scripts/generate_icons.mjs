#!/usr/bin/env node
// Reproducible multi-surface icon, tray glyph, and GitHub social preview generator for LunaMPV.
// Uses @resvg/resvg-js for deterministic anti-aliased SVG rasterization across macOS, Windows, and Linux.
// 100% pure 7-bit ASCII.

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const ICONS_DIR = path.join(ROOT, "src-tauri", "icons");
const TRAY_DIR = path.join(ICONS_DIR, "tray");
const ASSETS_DIR = path.join(ROOT, "assets");
const MASTER_SVG = path.join(ICONS_DIR, "logo.svg");
const SOCIAL_SVG = path.join(ASSETS_DIR, "social-preview.svg");

async function loadResvg() {
  try {
    const mod = await import("@resvg/resvg-js");
    return mod.Resvg || mod.default?.Resvg;
  } catch {
    const req = createRequire(import.meta.url);
    const mod = req("@resvg/resvg-js");
    return mod.Resvg;
  }
}

function renderSvgToPng(Resvg, svgText, width, height, loadFonts = false) {
  const opts = {
    fitTo: { mode: "width", value: width },
    font: {
      loadSystemFonts: loadFonts,
      defaultFontFamily: "Helvetica Neue",
    },
  };
  const resvg = new Resvg(svgText, opts);
  const rendered = resvg.render();
  if (height && rendered.height !== height) {
    // Aspect ratio is fixed by the viewBox; warn only on unexpected mismatch.
    console.warn(`Note: rendered ${rendered.width}x${rendered.height} (expected height ${height})`);
  }
  return rendered.asPng();
}

function buildMultiSizeIco(pngBuffers) {
  // Standard PNG-embedded ICO container (supported by Windows Vista through Windows 11).
  const count = pngBuffers.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: ICO
  header.writeUInt16LE(count, 4);

  const entries = Buffer.alloc(16 * count);
  let offset = 6 + 16 * count;
  for (let i = 0; i < count; i++) {
    const { size, data } = pngBuffers[i];
    const dim = size >= 256 ? 0 : size;
    const base = i * 16;
    entries.writeUInt8(dim, base);
    entries.writeUInt8(dim, base + 1);
    entries.writeUInt8(0, base + 2); // color palette
    entries.writeUInt8(0, base + 3); // reserved
    entries.writeUInt16LE(1, base + 4); // planes
    entries.writeUInt16LE(32, base + 6); // bits per pixel
    entries.writeUInt32LE(data.length, base + 8);
    entries.writeUInt32LE(offset, base + 12);
    offset += data.length;
  }
  return Buffer.concat([header, entries, ...pngBuffers.map((p) => p.data)]);
}

function makeTraySvg(glyphColor, dotColor) {
  const dot = dotColor
    ? `<circle cx="36.5" cy="36.5" r="5.5" fill="${dotColor}"/>`
    : "";
  // Optical 44x44 (@2x, logical 22pt) Crescent Play silhouette with balanced padding.
  return `<svg xmlns="http://www.w3.org/2000/svg" width="44" height="44" viewBox="0 0 44 44" fill="none">
  <g transform="translate(3, 3) scale(0.59375)">
    <path d="M38.87 10.64A22.50 22.50 0 1 0 48.60 45.71A18.36 18.36 0 1 1 38.87 10.64Z" fill="${glyphColor}"/>
    <path d="M35.2 22.8C35.2 20.9 37.3 19.7 38.9 20.7L51.1 28.3C52.6 29.2 52.6 31.4 51.1 32.3L38.9 39.9C37.3 40.9 35.2 39.7 35.2 37.8V22.8Z" fill="${glyphColor}"/>
  </g>
  ${dot}
</svg>
`;
}

async function main() {
  const Resvg = await loadResvg();
  fs.mkdirSync(ICONS_DIR, { recursive: true });
  fs.mkdirSync(TRAY_DIR, { recursive: true });
  fs.mkdirSync(ASSETS_DIR, { recursive: true });

  const masterSvg = fs.readFileSync(MASTER_SVG, "utf8");

  // 1. Desktop raster PNGs
  const desktopPngs = [
    ["32x32.png", 32],
    ["64x64.png", 64],
    ["128x128.png", 128],
    ["128x128@2x.png", 256],
    ["icon.png", 512],
  ];
  for (const [name, size] of desktopPngs) {
    fs.writeFileSync(path.join(ICONS_DIR, name), renderSvgToPng(Resvg, masterSvg, size, size));
  }

  // 2. Multi-size Windows ICO (16, 24, 32, 48, 64, 128, 256)
  const icoSizes = [16, 24, 32, 48, 64, 128, 256];
  const icoFrames = icoSizes.map((size) => ({
    size,
    data: renderSvgToPng(Resvg, masterSvg, size, size),
  }));
  fs.writeFileSync(path.join(ICONS_DIR, "icon.ico"), buildMultiSizeIco(icoFrames));

  // 3. macOS ICNS via iconutil when running on macOS
  if (process.platform === "darwin") {
    const iconsetDir = path.join(ICONS_DIR, "lunampv.iconset");
    fs.rmSync(iconsetDir, { recursive: true, force: true });
    fs.mkdirSync(iconsetDir, { recursive: true });
    const icnsEntries = [
      ["icon_16x16.png", 16],
      ["icon_16x16@2x.png", 32],
      ["icon_32x32.png", 32],
      ["icon_32x32@2x.png", 64],
      ["icon_128x128.png", 128],
      ["icon_128x128@2x.png", 256],
      ["icon_256x256.png", 256],
      ["icon_256x256@2x.png", 512],
      ["icon_512x512.png", 512],
      ["icon_512x512@2x.png", 1024],
    ];
    for (const [filename, size] of icnsEntries) {
      fs.writeFileSync(
        path.join(iconsetDir, filename),
        renderSvgToPng(Resvg, masterSvg, size, size),
      );
    }
    execFileSync("iconutil", ["-c", "icns", iconsetDir, "-o", path.join(ICONS_DIR, "icon.icns")]);
    fs.rmSync(iconsetDir, { recursive: true, force: true });
  }

  // 4. Dedicated 44x44 (@2x) System Tray & macOS Menu Bar icons
  const traySpecs = [
    ["tray-template", "#000000", null],
    ["tray-light", "#0F172A", null],
    ["tray-dark", "#F8FAFC", null],
    ["tray-light-active", "#0F172A", "#2563EB"],
    ["tray-dark-active", "#F8FAFC", "#8AB4F8"],
    ["tray-light-warn", "#0F172A", "#D97706"],
    ["tray-dark-warn", "#F8FAFC", "#FBBF24"],
  ];
  for (const [stem, glyphColor, dotColor] of traySpecs) {
    const svg = makeTraySvg(glyphColor, dotColor);
    fs.writeFileSync(path.join(TRAY_DIR, `${stem}.png`), renderSvgToPng(Resvg, svg, 44, 44));
  }

  // 5. GitHub Social Preview PNG (1280x640)
  if (fs.existsSync(SOCIAL_SVG)) {
    const socialSvg = fs.readFileSync(SOCIAL_SVG, "utf8");
    fs.writeFileSync(
      path.join(ASSETS_DIR, "social-preview.png"),
      renderSvgToPng(Resvg, socialSvg, 1280, 640, true),
    );
  }

  console.log("Generated LunaMPV desktop icons, tray glyphs, and 1280x640 social preview.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
