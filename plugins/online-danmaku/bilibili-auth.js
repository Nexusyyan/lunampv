// Bilibili Passport Web QR login flow using OS Keychain exclusively for secret persistence.

import { DEFAULT_USER_AGENT } from "./stream-resolver.js";

export const KEYCHAIN_ACCOUNT = "bilibili_cookies";
export const BILI_QR_GENERATE_URL =
  "https://passport.bilibili.com/x/passport-login/web/qrcode/generate";
export const BILI_QR_POLL_URL =
  "https://passport.bilibili.com/x/passport-login/web/qrcode/poll";

const REQUIRED_KEYS = ["SESSDATA", "bili_jct", "DedeUserID"];

function readBodyText(resp) {
  if (!resp || typeof resp !== "object") return "";
  if (typeof resp.body_text === "string") return resp.body_text;
  if (typeof resp.bodyText === "string") return resp.bodyText;
  return "";
}

export function extractBilibiliCookies(response, redirectUrl = "") {
  const found = {};

  // 1. Parse Set-Cookie headers array if provided by lunampv-plugin httpFetch.
  const setCookies = [];
  if (response && Array.isArray(response.set_cookies)) {
    setCookies.push(...response.set_cookies);
  }
  if (response && Array.isArray(response.setCookies)) {
    setCookies.push(...response.setCookies);
  }
  if (response && response.headers && typeof response.headers === "object") {
    for (const [k, v] of Object.entries(response.headers)) {
      if (k.toLowerCase() === "set-cookie") {
        if (Array.isArray(v)) setCookies.push(...v);
        else if (typeof v === "string") setCookies.push(v);
      }
    }
  }

  for (const rawHeader of setCookies) {
    if (typeof rawHeader !== "string") continue;
    const firstPair = rawHeader.split(";")[0];
    const eqIdx = firstPair.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = firstPair.slice(0, eqIdx).trim();
    const val = firstPair.slice(eqIdx + 1).trim();
    if (REQUIRED_KEYS.includes(name) && val.length > 0) {
      found[name] = val;
    }
  }

  // 2. Fallback / supplement from Bilibili passport redirect query parameters.
  if (typeof redirectUrl === "string" && redirectUrl.trim().length > 0) {
    try {
      const parsed = new URL(redirectUrl);
      for (const key of REQUIRED_KEYS) {
        const val = parsed.searchParams.get(key);
        if (val && !found[key]) {
          found[key] = val;
        }
      }
    } catch {
      // Ignore invalid redirect URL format.
    }
  }

  return found;
}

export function hasValidAuthCookies(cookies) {
  return Boolean(
    cookies &&
      typeof cookies === "object" &&
      typeof cookies.SESSDATA === "string" &&
      cookies.SESSDATA.length > 0,
  );
}

export function formatCookieHeader(cookies) {
  if (!hasValidAuthCookies(cookies)) return "";
  const parts = [];
  for (const key of REQUIRED_KEYS) {
    if (typeof cookies[key] === "string" && cookies[key].length > 0) {
      parts.push(`${key}=${cookies[key]}`);
    }
  }
  return parts.join("; ");
}

export function summarizeAuthState(cookies) {
  if (!hasValidAuthCookies(cookies)) {
    return { loggedIn: false, userIdMasked: "" };
  }
  const uid = String(cookies.DedeUserID || "");
  let masked = "Authenticated";
  if (uid.length >= 4) {
    masked = `${uid.slice(0, 2)}***${uid.slice(-2)}`;
  } else if (uid.length > 0) {
    masked = `${uid[0]}***`;
  }
  return { loggedIn: true, userIdMasked: masked };
}

export async function generateBilibiliQr(httpFetch) {
  const resp = await httpFetch.request({
    url: BILI_QR_GENERATE_URL,
    method: "GET",
    headers: {
      Referer: "https://www.bilibili.com/",
      "User-Agent": DEFAULT_USER_AGENT,
    },
  });
  const payload = JSON.parse(readBodyText(resp));
  if (!payload || payload.code !== 0 || !payload.data || !payload.data.url || !payload.data.qrcode_key) {
    throw new Error("Failed to generate Bilibili QR code");
  }
  return {
    url: String(payload.data.url),
    qrcodeKey: String(payload.data.qrcode_key),
  };
}

export async function pollBilibiliQr(httpFetch, qrcodeKey) {
  const resp = await httpFetch.request({
    url: `${BILI_QR_POLL_URL}?qrcode_key=${encodeURIComponent(qrcodeKey)}`,
    method: "GET",
    headers: {
      Referer: "https://www.bilibili.com/",
      "User-Agent": DEFAULT_USER_AGENT,
    },
  });
  const payload = JSON.parse(readBodyText(resp));
  if (!payload || payload.code !== 0 || !payload.data) {
    return { status: "error", message: "Unexpected passport poll response" };
  }
  const code = Number(payload.data.code);
  if (code === 86101) return { status: "waiting" };
  if (code === 86090) return { status: "scanned" };
  if (code === 86038) return { status: "expired" };
  if (code === 0) {
    const cookies = extractBilibiliCookies(resp, payload.data.url || "");
    if (!hasValidAuthCookies(cookies)) {
      return { status: "error", message: "Login confirmed but SESSDATA cookie was absent" };
    }
    return { status: "confirmed", cookies };
  }
  return { status: "error", message: String(payload.data.message || `Code ${code}`) };
}

export async function saveCookiesToKeychain(keychain, cookies) {
  if (!hasValidAuthCookies(cookies)) {
    throw new Error("Refusing to store incomplete Bilibili cookies");
  }
  const clean = {
    SESSDATA: cookies.SESSDATA,
    bili_jct: cookies.bili_jct || "",
    DedeUserID: cookies.DedeUserID || "",
    savedAt: Date.now(),
  };
  await keychain.set(KEYCHAIN_ACCOUNT, JSON.stringify(clean));
  return summarizeAuthState(clean);
}

export async function loadCookiesFromKeychain(keychain) {
  try {
    const raw = await keychain.get(KEYCHAIN_ACCOUNT);
    if (!raw || typeof raw !== "string") return null;
    const parsed = JSON.parse(raw);
    return hasValidAuthCookies(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function clearCookiesFromKeychain(keychain) {
  await keychain.delete(KEYCHAIN_ACCOUNT);
}
