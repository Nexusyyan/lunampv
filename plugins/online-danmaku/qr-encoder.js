// Pure-JS ISO/IEC 18004 QR Code encoder (Byte mode, Versions 1..10, ECC M/L) and SVG renderer.
// Zero external dependencies and zero external network requests.

// GF(256) tables with primitive polynomial 0x11D (x^8 + x^4 + x^3 + x^2 + 1).
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(function initGaloisField() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

export function rsGeneratorPoly(ecCount) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < ecCount; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

export function rsComputeRemainder(dataBytes, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < dataBytes.length; i++) {
    const factor = dataBytes[i] ^ rem[0];
    for (let j = 0; j < ecCount - 1; j++) {
      rem[j] = rem[j + 1];
    }
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

// Alignment pattern center coordinates for Versions 1..10.
const ALIGNMENT_CENTERS = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

// [totalDataCodewords, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data]
const VERSION_TABLE = {
  M: [
    null,
    [16, 10, 1, 16, 0, 0],
    [28, 16, 1, 28, 0, 0],
    [44, 26, 1, 44, 0, 0],
    [64, 18, 2, 32, 0, 0],
    [86, 24, 2, 43, 0, 0],
    [108, 16, 4, 27, 0, 0],
    [124, 18, 4, 31, 0, 0],
    [154, 22, 2, 38, 2, 39],
    [182, 22, 3, 36, 2, 37],
    [216, 26, 4, 43, 1, 44],
  ],
  L: [
    null,
    [19, 7, 1, 19, 0, 0],
    [34, 10, 1, 34, 0, 0],
    [55, 15, 1, 55, 0, 0],
    [80, 20, 1, 80, 0, 0],
    [108, 26, 1, 108, 0, 0],
    [136, 18, 2, 68, 0, 0],
    [156, 20, 2, 78, 0, 0],
    [194, 24, 2, 97, 0, 0],
    [232, 30, 2, 116, 0, 0],
    [274, 18, 2, 68, 2, 69],
  ],
};

// Format indicator bits per ISO/IEC 18004: L=01, M=00.
const EC_FORMAT_BITS = { L: 0b01, M: 0b00 };

function utf8Bytes(str) {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(str);
  }
  const encoded = unescape(encodeURIComponent(str));
  const out = new Uint8Array(encoded.length);
  for (let i = 0; i < encoded.length; i++) out[i] = encoded.charCodeAt(i);
  return out;
}

function maxByteCapacity(version, level) {
  const spec = VERSION_TABLE[level][version];
  const totalData = spec[0];
  const countBits = version <= 9 ? 8 : 16;
  return Math.floor((totalData * 8 - 4 - countBits) / 8);
}

function chooseVersion(byteLength, preferredLevel = "M") {
  const level = preferredLevel === "L" ? "L" : "M";
  for (let v = 1; v <= 10; v++) {
    if (byteLength <= maxByteCapacity(v, level)) {
      return { version: v, level };
    }
  }
  if (level === "M") {
    for (let v = 1; v <= 10; v++) {
      if (byteLength <= maxByteCapacity(v, "L")) {
        return { version: v, level: "L" };
      }
    }
  }
  throw new Error(`QR payload too long (${byteLength} bytes, max 271 bytes)`);
}

function encodeDataCodewords(bytes, version, level) {
  const spec = VERSION_TABLE[level][version];
  const totalData = spec[0];
  const countBits = version <= 9 ? 8 : 16;
  const bits = [];

  const pushBits = (value, bitCount) => {
    for (let i = bitCount - 1; i >= 0; i--) {
      bits.push((value >>> i) & 1);
    }
  };

  // Mode indicator 0100 (Byte mode) + length + payload bytes.
  pushBits(0b0100, 4);
  pushBits(bytes.length, countBits);
  for (let i = 0; i < bytes.length; i++) {
    pushBits(bytes[i], 8);
  }

  // Terminator (up to 4 zero bits).
  const capacityBits = totalData * 8;
  const termLen = Math.min(4, capacityBits - bits.length);
  for (let i = 0; i < termLen; i++) bits.push(0);

  // Pad to byte boundary.
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = new Uint8Array(totalData);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let b = 0; b < 8; b++) val = (val << 1) | bits[i + b];
    codewords[byteIdx++] = val;
  }

  // Pad alternating 0xEC and 0x11 codewords.
  const padBytes = [0xec, 0x11];
  let padTurn = 0;
  while (byteIdx < totalData) {
    codewords[byteIdx++] = padBytes[padTurn % 2];
    padTurn++;
  }
  return codewords;
}

function buildFinalCodewords(dataCodewords, version, level) {
  const [, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] = VERSION_TABLE[level][version];
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;

  for (let i = 0; i < g1Blocks; i++) {
    const slice = dataCodewords.subarray(offset, offset + g1Data);
    offset += g1Data;
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeRemainder(slice, ecPerBlock));
  }
  for (let i = 0; i < g2Blocks; i++) {
    const slice = dataCodewords.subarray(offset, offset + g2Data);
    offset += g2Data;
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeRemainder(slice, ecPerBlock));
  }

  const maxDataLen = Math.max(g1Data, g2Data);
  const out = [];
  for (let col = 0; col < maxDataLen; col++) {
    for (let b = 0; b < dataBlocks.length; b++) {
      if (col < dataBlocks[b].length) out.push(dataBlocks[b][col]);
    }
  }
  for (let col = 0; col < ecPerBlock; col++) {
    for (let b = 0; b < ecBlocks.length; b++) {
      out.push(ecBlocks[b][col]);
    }
  }
  return new Uint8Array(out);
}

export function computeFormatBits(level, mask) {
  const data = (EC_FORMAT_BITS[level] << 3) | (mask & 0x7);
  let rem = data << 10;
  const poly = 0x537;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) {
      rem ^= poly << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

export function computeVersionBits(version) {
  let rem = version << 12;
  const poly = 0x1f25;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) {
      rem ^= poly << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function createMatrix(size) {
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunction = Array.from({ length: size }, () => new Uint8Array(size));
  return { size, modules, isFunction };
}

function setFunc(grid, r, c, dark) {
  if (r < 0 || c < 0 || r >= grid.size || c >= grid.size) return;
  grid.modules[r][c] = dark ? 1 : 0;
  grid.isFunction[r][c] = 1;
}

function drawFinderPattern(grid, topRow, leftCol) {
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const r = topRow + dr;
      const c = leftCol + dc;
      if (r < 0 || c < 0 || r >= grid.size || c >= grid.size) continue;
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      setFunc(grid, r, c, inOuter && (onBorder || inCenter));
    }
  }
}

function drawAlignmentPattern(grid, centerR, centerC) {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const dist = Math.max(Math.abs(dr), Math.abs(dc));
      setFunc(grid, centerR + dr, centerC + dc, dist !== 1);
    }
  }
}

function drawFunctionPatterns(grid, version) {
  const size = grid.size;

  // Timing patterns.
  for (let i = 0; i < size; i++) {
    setFunc(grid, 6, i, i % 2 === 0);
    setFunc(grid, i, 6, i % 2 === 0);
  }

  // Finder patterns and separators.
  drawFinderPattern(grid, 0, 0);
  drawFinderPattern(grid, 0, size - 7);
  drawFinderPattern(grid, size - 7, 0);

  // Alignment patterns.
  const centers = ALIGNMENT_CENTERS[version];
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      const r = centers[i];
      const c = centers[j];
      const isCorner =
        (i === 0 && j === 0) ||
        (i === 0 && j === centers.length - 1) ||
        (i === centers.length - 1 && j === 0);
      if (!isCorner) {
        drawAlignmentPattern(grid, r, c);
      }
    }
  }

  // Reserve format info cells (written after mask selection) and dark module.
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(grid, 8, i, false);
      setFunc(grid, i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(grid, 8, size - 1 - i, false);
  }
  for (let i = 0; i < 7; i++) {
    setFunc(grid, size - 1 - i, 8, false);
  }
  setFunc(grid, size - 8, 8, true);

  // Version info blocks for V7..V10.
  if (version >= 7) {
    const vBits = computeVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = Boolean((vBits >>> i) & 1);
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunc(grid, a, b, bit);
      setFunc(grid, b, a, bit);
    }
  }
}

function drawFormatInfo(grid, level, mask) {
  const size = grid.size;
  const bits = computeFormatBits(level, mask);
  const getBit = (idx) => Boolean((bits >>> idx) & 1);

  // First copy around top-left finder (bits 14..0).
  const tlCoords = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ];
  for (let i = 0; i < 15; i++) {
    const [r, c] = tlCoords[i];
    setFunc(grid, r, c, getBit(14 - i));
  }

  // Second copy split across bottom-left (bits 14..8) and top-right (bits 7..0).
  for (let i = 0; i < 7; i++) {
    setFunc(grid, size - 1 - i, 8, getBit(14 - i));
  }
  for (let i = 0; i < 8; i++) {
    setFunc(grid, 8, size - 8 + i, getBit(7 - i));
  }
  // Fixed dark module.
  setFunc(grid, size - 8, 8, true);
}

function placeDataBits(grid, codewords) {
  const size = grid.size;
  const totalBits = codewords.length * 8;
  let bitIndex = 0;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // Skip vertical timing column.
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let offset = 0; offset < 2; offset++) {
        const c = right - offset;
        if (grid.isFunction[r][c]) continue;
        let dark = 0;
        if (bitIndex < totalBits) {
          const cw = codewords[bitIndex >>> 3];
          dark = (cw >>> (7 - (bitIndex & 7))) & 1;
          bitIndex++;
        }
        grid.modules[r][c] = dark;
      }
    }
    upward = !upward;
  }
}

function maskCondition(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function applyMask(grid, mask) {
  const size = grid.size;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!grid.isFunction[r][c] && maskCondition(mask, r, c)) {
        grid.modules[r][c] ^= 1;
      }
    }
  }
}

function scorePenalty(modules) {
  const size = modules.length;
  let penalty = 0;

  // Rule 1: adjacent runs of 5+ same-color modules in rows and columns.
  for (let r = 0; r < size; r++) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 solid blocks.
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c];
      if (
        v === modules[r][c + 1] &&
        v === modules[r + 1][c] &&
        v === modules[r + 1][c + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 3: finder-like patterns 10111010000 or 00001011101.
  const matchPattern = (arr) => {
    let hits = 0;
    for (let i = 0; i <= arr.length - 11; i++) {
      if (
        (arr[i] === 1 &&
          arr[i + 1] === 0 &&
          arr[i + 2] === 1 &&
          arr[i + 3] === 1 &&
          arr[i + 4] === 1 &&
          arr[i + 5] === 0 &&
          arr[i + 6] === 1 &&
          arr[i + 7] === 0 &&
          arr[i + 8] === 0 &&
          arr[i + 9] === 0 &&
          arr[i + 10] === 0) ||
        (arr[i] === 0 &&
          arr[i + 1] === 0 &&
          arr[i + 2] === 0 &&
          arr[i + 3] === 0 &&
          arr[i + 4] === 1 &&
          arr[i + 5] === 0 &&
          arr[i + 6] === 1 &&
          arr[i + 7] === 1 &&
          arr[i + 8] === 1 &&
          arr[i + 9] === 0 &&
          arr[i + 10] === 1)
      ) {
        hits++;
      }
    }
    return hits * 40;
  };
  for (let r = 0; r < size; r++) {
    penalty += matchPattern(modules[r]);
  }
  const colBuf = new Uint8Array(size);
  for (let c = 0; c < size; c++) {
    for (let r = 0; r < size; r++) colBuf[r] = modules[r][c];
    penalty += matchPattern(colBuf);
  }

  // Rule 4: dark module balance around 50%.
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) darkCount += modules[r][c];
  }
  const total = size * size;
  const pctDeviation = Math.abs((darkCount * 100) / total - 50);
  penalty += Math.floor(pctDeviation / 5) * 10;

  return penalty;
}

export function encodeQrMatrix(text, options = {}) {
  const bytes = utf8Bytes(String(text || ""));
  const { version, level } = chooseVersion(bytes.length, options.level || "M");
  const size = 21 + (version - 1) * 4;
  const dataCodewords = encodeDataCodewords(bytes, version, level);
  const finalCodewords = buildFinalCodewords(dataCodewords, version, level);

  const grid = createMatrix(size);
  drawFunctionPatterns(grid, version);
  placeDataBits(grid, finalCodewords);

  let bestMask = 0;
  let bestPenalty = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    applyMask(grid, mask);
    drawFormatInfo(grid, level, mask);
    const penalty = scorePenalty(grid.modules);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
    }
    applyMask(grid, mask); // XOR reverts cleanly.
  }

  applyMask(grid, bestMask);
  drawFormatInfo(grid, level, bestMask);

  return {
    version,
    level,
    mask: bestMask,
    size,
    modules: grid.modules.map((row) => Array.from(row)),
  };
}

export function renderQrSvg(text, options = {}) {
  const qr = typeof text === "object" && text && text.modules ? text : encodeQrMatrix(text, options);
  const quiet = typeof options.quietZone === "number" ? Math.max(2, Math.floor(options.quietZone)) : 4;
  const darkColor = typeof options.darkColor === "string" ? options.darkColor : "#0F172A";
  const lightColor = typeof options.lightColor === "string" ? options.lightColor : "#FFFFFF";
  const displaySize = typeof options.sizePx === "number" ? options.sizePx : 176;
  const total = qr.size + quiet * 2;

  const segments = [];
  for (let r = 0; r < qr.size; r++) {
    let runStart = -1;
    for (let c = 0; c <= qr.size; c++) {
      const dark = c < qr.size && qr.modules[r][c] === 1;
      if (dark && runStart < 0) {
        runStart = c;
      } else if (!dark && runStart >= 0) {
        const len = c - runStart;
        segments.push(`M${runStart + quiet},${r + quiet}h${len}v1h-${len}z`);
        runStart = -1;
      }
    }
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${displaySize}" height="${displaySize}" shape-rendering="crispEdges" role="img" aria-label="Bilibili Login QR Code">`,
    `<rect width="${total}" height="${total}" fill="${lightColor}" rx="2"/>`,
    `<path d="${segments.join("")}" fill="${darkColor}"/>`,
    `</svg>`,
  ].join("");
}
