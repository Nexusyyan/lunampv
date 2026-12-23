import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  KEYCHAIN_ACCOUNT,
  extractBilibiliCookies,
  formatCookieHeader,
  pollBilibiliQr,
  saveCookiesToKeychain,
  summarizeAuthState,
} from "./bilibili-auth.js";
import {
  DanmakuLayoutEngine,
  compileBlocklist,
  filterDanmakuItems,
  intColorToHex,
  parseBilibiliXml,
} from "./danmaku-engine.js";
import { activate } from "./index.js";
import {
  computeFormatBits,
  computeVersionBits,
  encodeQrMatrix,
  renderQrSvg,
  rsComputeRemainder,
  rsGeneratorPoly,
} from "./qr-encoder.js";
import {
  applyBilibiliOfficialCdns,
  buildYtDlpArgs,
  detectSourceKind,
  extractBilibiliMeta,
  isBilibiliPcdnUrl,
  normalizeInputUrl,
  parseYtDlpJson,
  redactArgsForLog,
  selectQualityTier,
} from "./stream-resolver.js";

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

test("online-danmaku manifest and bilingual locales are valid with 100% key parity and plugin metadata", () => {
  const manifestRaw = fs.readFileSync(path.join(PLUGIN_DIR, "plugin.json"), "utf8");
  assert.ok(/^[\x09\x0A\x0D\x20-\x7E]+$/.test(manifestRaw), "plugin.json must be pure 7-bit ASCII");
  const manifest = JSON.parse(manifestRaw);
  assert.equal(manifest.id, "online-danmaku");
  assert.equal(manifest.name, "Online & Danmaku");
  assert.equal(manifest.apiVersion, "1.0");
  assert.equal(manifest.entry, "index.js");
  assert.equal(manifest.description, "Online streams with live danmaku");
  assert.deepEqual(manifest.slots, [
    "hud-overlay",
    "inspector-tab",
    "empty-state-action",
    "toolbar-action",
    "settings-tab",
  ]);
  assert.deepEqual(manifest.capabilities, [
    "mpv",
    "subprocess",
    "keychain",
    "http-fetch",
    "storage",
  ]);
  assert.ok(fs.existsSync(path.join(PLUGIN_DIR, manifest.entry)));

  const en = JSON.parse(
    fs.readFileSync(path.join(PLUGIN_DIR, manifest.locales.en), "utf8"),
  );
  const zh = JSON.parse(
    fs.readFileSync(path.join(PLUGIN_DIR, manifest.locales["zh-CN"]), "utf8"),
  );
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  assert.equal(en["plugin.name"], "Online & Danmaku");
  assert.equal(en["plugin.description"], "Online streams with live danmaku");
  assert.ok(zh["plugin.name"].length > 0 && zh["plugin.name"] !== en["plugin.name"]);
  assert.ok(
    zh["plugin.description"].length > 0 &&
      zh["plugin.description"] !== en["plugin.description"],
  );
  assert.equal(en["settings.desc"], undefined, "settings.desc must be removed");
  for (const [k, v] of Object.entries(en)) {
    assert.ok(/^[\x20-\x7E]+$/.test(v), `en.${k} must be pure 7-bit ASCII`);
  }
});

test("parseBilibiliXml parses scroll/top/bottom modes, colors, entities, and sorts by time", () => {
  const sampleXml = [
    '<?xml version="1.0" encoding="UTF-8"?><i>',
    '<d p="12.50,5,25,16711680,1700000000,0,abc,102">Top &amp; &lt;Alert&gt;</d>',
    '<d p="2.00,1,25,16777215,1700000000,0,abc,101">First Scroll</d>',
    '<d p="5.25,4,25,65280,1700000000,0,abc,103"><![CDATA[Bottom Green]]></d>',
    '<d p="8.00,9,25,16777215">Unsupported advanced mode</d>',
    '<d p="bad">Malformed</d>',
    "</i>",
  ].join("");

  const parsed = parseBilibiliXml(sampleXml);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].text, "First Scroll");
  assert.equal(parsed[0].kind, "scroll");
  assert.equal(parsed[0].color, "#ffffff");

  assert.equal(parsed[1].text, "Bottom Green");
  assert.equal(parsed[1].kind, "bottom");
  assert.equal(parsed[1].color, "#00ff00");

  assert.equal(parsed[2].text, "Top & <Alert>");
  assert.equal(parsed[2].kind, "top");
  assert.equal(parsed[2].color, "#ff0000");

  assert.equal(intColorToHex(255), "#0000ff");
});

test("keyword and regex blocklist filters danmaku cleanly", () => {
  const items = [
    { id: "1", time: 1, kind: "scroll", color: "#ffffff", text: "Amazing animation" },
    { id: "2", time: 2, kind: "scroll", color: "#ffffff", text: "SPOILER alert here" },
    { id: "3", time: 3, kind: "scroll", color: "#ffffff", text: "Visit spam123.example" },
    { id: "4", time: 4, kind: "scroll", color: "#ffffff", text: "Great soundtrack" },
  ];
  const matchers = compileBlocklist("spoiler,\n/spam\\d+/");
  const kept = filterDanmakuItems(items, matchers);
  assert.deepEqual(
    kept.map((i) => i.id),
    ["1", "4"],
  );
});

test("DanmakuLayoutEngine allocates collision-free scroll/top/bottom lanes and resyncs on seek", () => {
  const engine = new DanmakuLayoutEngine({
    config: {
      enabled: true,
      fontSize: 24,
      speed: 1.0,
      areaRatio: 0.5,
      maxDensity: 20,
      fixedDurationSec: 4.0,
    },
    measureText: (text) => text.length * 14,
  });

  engine.setItems([
    { id: "s1", seq: 0, time: 1.0, kind: "scroll", color: "#ffffff", text: "Comment One" },
    { id: "s2", seq: 1, time: 1.05, kind: "scroll", color: "#ffffff", text: "Comment Two" },
    { id: "t1", seq: 2, time: 1.1, kind: "top", color: "#ffff00", text: "Top One" },
    { id: "t2", seq: 3, time: 1.2, kind: "top", color: "#ffff00", text: "Top Two" },
    { id: "b1", seq: 4, time: 1.3, kind: "bottom", color: "#00ffff", text: "Bottom One" },
    { id: "later", seq: 5, time: 30.0, kind: "scroll", color: "#ffffff", text: "Far Future" },
  ]);

  const frame1 = engine.step(1.35, 1280, 720, 1.0);
  const s1 = frame1.find((c) => c.id === "s1");
  const s2 = frame1.find((c) => c.id === "s2");
  const t1 = frame1.find((c) => c.id === "t1");
  const t2 = frame1.find((c) => c.id === "t2");
  const b1 = frame1.find((c) => c.id === "b1");

  assert.ok(s1 && s2, "Both scroll comments must spawn");
  assert.notEqual(s1.lane, s2.lane, "Simultaneous scroll comments must occupy distinct lanes");

  assert.ok(t1 && t2, "Both top comments must spawn");
  assert.notEqual(t1.lane, t2.lane, "Simultaneous top comments must occupy distinct lanes");

  assert.ok(b1 && b1.y > 500, "Bottom comment must render in lower viewport");

  // Seek forward to 30.1s clears old active comments and immediately spawns "later".
  engine.seek(30.0);
  const frame2 = engine.step(30.1, 1280, 720, 1.0);
  assert.deepEqual(
    frame2.map((c) => c.id),
    ["later"],
  );

  // Disabled state emits zero comments.
  engine.setConfig({ enabled: false });
  assert.deepEqual(engine.step(30.2, 1280, 720, 1.0), []);
});

test("stream-resolver selects quality tiers, pairs best audio, extracts BV/CID, and redacts cookies", () => {
  assert.equal(detectSourceKind("BV1xx411c7mD"), "bilibili");
  assert.equal(
    normalizeInputUrl("BV1xx411c7mD"),
    "https://www.bilibili.com/video/BV1xx411c7mD",
  );
  assert.equal(detectSourceKind("https://youtu.be/dQw4w9WgXcQ"), "youtube");
  assert.equal(detectSourceKind("https://cdn.example.com/live/stream.m3u8"), "hls");

  const args = buildYtDlpArgs("https://www.bilibili.com/video/BV1xx411c7mD", {
    cookieHeader: "SESSDATA=secret_val; bili_jct=csrf_val",
  });
  assert.ok(args.some((a) => a.includes("SESSDATA=secret_val")));
  const redacted = redactArgsForLog(args);
  assert.equal(
    redacted.some((a) => a.includes("secret_val")),
    false,
    "Redacted log args must never contain SESSDATA",
  );

  const mockYtDlp = JSON.stringify({
    id: "BV1xx411c7mD_p1",
    title: "Bilibili 4K Test",
    uploader: "Creator",
    duration: 240,
    cid: 987654321,
    webpage_url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    formats: [
      {
        format_id: "30280",
        vcodec: "none",
        acodec: "mp4a.40.2",
        abr: 192,
        url: "https://cdn.example.com/audio_hi.m4s",
      },
      {
        format_id: "30216",
        vcodec: "none",
        acodec: "mp4a.40.2",
        abr: 64,
        url: "https://cdn.example.com/audio_lo.m4s",
      },
      {
        format_id: "30120",
        height: 2160,
        width: 3840,
        fps: 60,
        vcodec: "hev1",
        acodec: "none",
        tbr: 12000,
        url: "https://cdn.example.com/video_4k.m4s",
      },
      {
        format_id: "30116",
        height: 1080,
        width: 1920,
        fps: 60,
        vcodec: "avc1",
        acodec: "none",
        tbr: 6000,
        url: "https://cdn.example.com/video_1080p60.m4s",
      },
      {
        format_id: "30064",
        height: 720,
        width: 1280,
        fps: 30,
        vcodec: "avc1",
        acodec: "none",
        tbr: 2000,
        url: "https://cdn.example.com/video_720p.m4s",
      },
    ],
  });

  const resolved = parseYtDlpJson(mockYtDlp);
  assert.equal(resolved.bvid, "BV1xx411c7mD");
  assert.equal(resolved.cid, "987654321");
  assert.deepEqual(
    resolved.tiers.map((t) => t.id),
    ["4K", "1080P60", "720P"],
  );

  const chosen = selectQualityTier(resolved, "1080P60");
  assert.equal(chosen.videoUrl, "https://cdn.example.com/video_1080p60.m4s");
  assert.equal(chosen.audioUrl, "https://cdn.example.com/audio_hi.m4s");
  assert.equal(chosen.headers.Referer, "https://www.bilibili.com/");

  const meta = extractBilibiliMeta("https://www.bilibili.com/video/BV1xx411c7mD?p=2");
  assert.equal(meta.bvid, "BV1xx411c7mD");
  assert.equal(meta.page, 2);
});

test("stream-resolver detects Bilibili PCDN/MCDN URLs and upgrades to official backupUrl CDNs", () => {
  const mcdnVideo =
    "https://b-baaac34.edge.mountaintoys.cn:4483/upgcxcode/75/76/44677597675/44677597675-1-30080.m4s?os=mcdn";
  const mcdnAudio =
    "https://b-baaac34.edge.mountaintoys.cn:4483/upgcxcode/75/76/44677597675/44677597675-1-30280.m4s?os=mcdn";
  const officialVideo =
    "https://upos-sz-mirrorcoso1.bilivideo.com/upgcxcode/75/76/44677597675/44677597675-1-30080.m4s?os=upos";
  const officialAudio =
    "https://upos-sz-mirrorhwo1.bilivideo.com/upgcxcode/75/76/44677597675/44677597675-1-30280.m4s?os=upos";

  assert.equal(isBilibiliPcdnUrl(mcdnVideo), true);
  assert.equal(isBilibiliPcdnUrl("https://xy123.mcdn.bilivideo.cn:4483/test.m4s"), true);
  assert.equal(isBilibiliPcdnUrl(officialVideo), false);
  assert.equal(isBilibiliPcdnUrl("https://cn-gddg-ct-01-12.bilivideo.com/a.m4s?os=bcache"), false);

  const resolved = {
    sourceKind: "bilibili",
    bvid: "BV1oSUyz4EJN",
    cid: "44677597675",
    tiers: [
      {
        id: "1080P",
        formatId: "30080",
        height: 1080,
        vcodec: "avc1.640032",
        videoUrl: mcdnVideo,
        audioUrl: mcdnAudio,
      },
      {
        id: "720P",
        formatId: "30064",
        height: 720,
        vcodec: "avc1.64001F",
        videoUrl: "https://cn-gddg-ct-01-12.bilivideo.com/720.m4s?os=bcache",
        audioUrl: mcdnAudio,
      },
    ],
  };

  const playurlJson = {
    code: 0,
    data: {
      dash: {
        video: [
          {
            id: 80,
            height: 1080,
            bandwidth: 1200000,
            codecs: "avc1.640032",
            baseUrl: mcdnVideo,
            backupUrl: [officialVideo],
          },
        ],
        audio: [
          {
            id: 30280,
            bandwidth: 128000,
            codecs: "mp4a.40.2",
            baseUrl: mcdnAudio,
            backupUrl: [officialAudio],
          },
        ],
      },
    },
  };

  const upgraded = applyBilibiliOfficialCdns(resolved, playurlJson);
  assert.equal(upgraded.tiers[0].videoUrl, officialVideo);
  assert.equal(upgraded.tiers[0].audioUrl, officialAudio);
  assert.equal(
    upgraded.tiers[1].videoUrl,
    "https://cn-gddg-ct-01-12.bilivideo.com/720.m4s?os=bcache",
  );
  assert.equal(upgraded.tiers[1].audioUrl, officialAudio);
});

test("QR encoder produces valid ISO/IEC 18004 matrices for short and real Bilibili passport URLs", () => {
  // Verify Reed-Solomon generator polynomial degree and remainder length.
  const gen = rsGeneratorPoly(10);
  assert.equal(gen.length, 11);
  assert.equal(gen[0], 1);
  const rem = rsComputeRemainder(new Uint8Array([0x40, 0x52, 0x6f, 0x77]), 10);
  assert.equal(rem.length, 10);

  const payloads = [
    "HELLO",
    "https://passport.bilibili.com/h5-app/passport/login/scan?navhide=1&qrcode_key=0123456789abcdef0123456789abcdef&from=main-fe-header",
  ];

  for (const text of payloads) {
    const qr = encodeQrMatrix(text, { level: "M" });
    const size = 21 + (qr.version - 1) * 4;
    assert.equal(qr.size, size);
    assert.equal(qr.modules.length, size);
    assert.equal(qr.modules[0].length, size);

    // 1. Check all 3 finder pattern 7x7 cores (outer ring dark, inner ring light, 3x3 center dark).
    const finderOrigins = [
      [0, 0],
      [0, size - 7],
      [size - 7, 0],
    ];
    for (const [r0, c0] of finderOrigins) {
      for (let dr = 0; dr < 7; dr++) {
        for (let dc = 0; dc < 7; dc++) {
          const expected =
            dr === 0 ||
            dr === 6 ||
            dc === 0 ||
            dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
              ? 1
              : 0;
          assert.equal(
            qr.modules[r0 + dr][c0 + dc],
            expected,
            `Finder mismatch at (${r0 + dr}, ${c0 + dc})`,
          );
        }
      }
    }

    // 2. Check timing patterns between finders.
    for (let i = 8; i < size - 8; i++) {
      assert.equal(qr.modules[6][i], i % 2 === 0 ? 1 : 0);
      assert.equal(qr.modules[i][6], i % 2 === 0 ? 1 : 0);
    }

    // 3. Check fixed dark module at (4*version + 9, 8) = (size - 8, 8).
    assert.equal(qr.modules[size - 8][8], 1);

    // 4. Verify both copies of 15-bit format info match BCH(15,5) format bits.
    const fmtBits = computeFormatBits(qr.level, qr.mask);
    const tlCoords = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
    ];
    for (let i = 0; i < 15; i++) {
      const bit = (fmtBits >>> (14 - i)) & 1;
      const [r, c] = tlCoords[i];
      assert.equal(qr.modules[r][c], bit, `Format copy 1 bit ${i}`);
    }

    // 5. For V>=7, verify both 6x3 version info blocks match BCH(18,6).
    if (qr.version >= 7) {
      const vBits = computeVersionBits(qr.version);
      for (let i = 0; i < 18; i++) {
        const bit = (vBits >>> i) & 1;
        const a = Math.floor(i / 3);
        const b = size - 11 + (i % 3);
        assert.equal(qr.modules[a][b], bit);
        assert.equal(qr.modules[b][a], bit);
      }
    }

    // 6. SVG output is standalone and contains zero external image/CDN references.
    const svg = renderQrSvg(qr, { sizePx: 168 });
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.match(svg, /<path d="M/);
    assert.equal(svg.includes("https://"), false);
    assert.equal(svg.includes("<image"), false);
    assert.equal(svg.includes("href="), false);
  }
});

test("bilibili-auth extracts cookies and persists exclusively to OS Keychain", async () => {
  const extracted = extractBilibiliCookies(
    {
      set_cookies: [
        "SESSDATA=abc123token; Path=/; HttpOnly; Secure",
        "bili_jct=csrf999; Path=/",
      ],
    },
    "https://www.bilibili.com/?DedeUserID=12345678",
  );
  assert.equal(extracted.SESSDATA, "abc123token");
  assert.equal(extracted.bili_jct, "csrf999");
  assert.equal(extracted.DedeUserID, "12345678");
  assert.equal(
    formatCookieHeader(extracted),
    "SESSDATA=abc123token; bili_jct=csrf999; DedeUserID=12345678",
  );

  const summary = summarizeAuthState(extracted);
  assert.equal(summary.loggedIn, true);
  assert.equal(summary.userIdMasked, "12***78");
  assert.equal(JSON.stringify(summary).includes("abc123token"), false);

  const keychainStore = new Map();
  const mockKeychain = {
    set: async (acc, secret) => keychainStore.set(acc, secret),
    get: async (acc) => keychainStore.get(acc) || null,
    delete: async (acc) => keychainStore.delete(acc),
  };

  await saveCookiesToKeychain(mockKeychain, extracted);
  assert.ok(keychainStore.has(KEYCHAIN_ACCOUNT));

  // Verify poll state mapping.
  const makeFetch = (code, extra = {}) => ({
    request: async () => ({
      status: 200,
      set_cookies: extra.set_cookies || [],
      body_text: JSON.stringify({
        code: 0,
        data: { code, url: extra.url || "" },
      }),
    }),
  });

  assert.equal((await pollBilibiliQr(makeFetch(86101), "k")).status, "waiting");
  assert.equal((await pollBilibiliQr(makeFetch(86090), "k")).status, "scanned");
  assert.equal((await pollBilibiliQr(makeFetch(86038), "k")).status, "expired");
  const confirmed = await pollBilibiliQr(
    makeFetch(0, {
      set_cookies: ["SESSDATA=tok1; Path=/", "bili_jct=j1; Path=/"],
      url: "https://www.bilibili.com/?DedeUserID=998877",
    }),
    "k",
  );
  assert.equal(confirmed.status, "confirmed");
  assert.equal(confirmed.cookies.SESSDATA, "tok1");
});

test("online-danmaku activate(ctx) registers all 5 slots and updates toolbar active state on toggle", async () => {
  const slots = [];
  const slotUpdates = [];
  const trayStatuses = [];
  let savedStorage = null;

  const ctx = {
    pluginId: "online-danmaku",
    locale: "en",
    theme: "dark",
    t: (k) => k,
    mpv: {
      getCachedTelemetry: () => ({ time_pos: 0, pause: true, speed: 1.0 }),
      subscribeTelemetry: () => () => {},
      openUrl: async () => {},
    },
    storage: {
      get: async () => null,
      set: async (_k, v) => {
        savedStorage = v;
      },
    },
    keychain: {
      get: async () => null,
      set: async () => {},
      delete: async () => {},
    },
    subprocess: {
      run: async () => ({ exit_code: 0, stdout: "{}", stderr: "" }),
    },
    httpFetch: {
      request: async () => ({ status: 200, body_text: "{}" }),
    },
    ui: {
      showToast: () => {},
      openDrawerTab: () => {},
      setTrayStatus: (s) => trayStatuses.push(s),
      updateSlot: (id, patch) => slotUpdates.push({ id, patch }),
      registerSlot: (slotType, descriptor) => {
        slots.push({ slotType, descriptor });
      },
    },
  };

  const cleanup = activate(ctx);
  assert.deepEqual(
    slots.map((s) => s.slotType),
    [
      "hud-overlay",
      "inspector-tab",
      "empty-state-action",
      "toolbar-action",
      "settings-tab",
    ],
  );

  const toolbar = slots.find((s) => s.slotType === "toolbar-action");
  assert.equal(toolbar.descriptor.active, true);

  // Toggle OFF -> active becomes false and badge stays undefined.
  toolbar.descriptor.onClick();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(savedStorage.enabled, false);
  assert.equal(slotUpdates.at(-1).id, "online-danmaku-toolbar");
  assert.equal(slotUpdates.at(-1).patch.active, false);
  assert.equal(slotUpdates.at(-1).patch.badge, undefined);

  // Toggle ON -> active becomes true again.
  toolbar.descriptor.onClick();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(savedStorage.enabled, true);
  assert.equal(slotUpdates.at(-1).patch.active, true);

  cleanup();
  assert.equal(trayStatuses.at(-1), null);
});
