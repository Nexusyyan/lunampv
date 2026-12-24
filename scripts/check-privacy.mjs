#!/usr/bin/env node
// Static privacy and secret hygiene gate for LunaMPV.
// Zero external dependencies; works identically on macOS, Windows, and Linux.

import fs from "node:fs";
import path from "node:path";

const EXCLUDE_DIRS = new Set([
  ".git",
  ".cache",
  ".venv",
  "__pycache__",
  "target",
  "node_modules",
  "dist",
  "dist-release",
  "release-artifacts",
  "release-stage",
  "gen",
]);

const SKIP_FILES = new Set([
  "Cargo.lock",
  "pnpm-lock.yaml",
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
]);

const TEXT_EXTENSIONS = new Set([
  ".rs",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".toml",
  ".yml",
  ".yaml",
  ".md",
  ".ps1",
  ".sh",
  ".css",
  ".html",
  ".vpy",
  ".txt",
]);

const ALLOWED_PATH_USERS = new Set([
  "demo",
  "user",
  "users",
  "example",
  "runner",
  "yourname",
  "you",
  "alice",
  "bob",
  "ci",
  "admin",
  "guest",
  "username",
]);

const RULES = [
  {
    id: "private-key",
    re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP |DSA |ENCRYPTED )?PRIVATE KEY-----/g,
  },
  {
    id: "github-token",
    re: /\b(?:ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|gho_[A-Za-z0-9]{30,})\b/g,
  },
  {
    id: "aws-access-key",
    re: /\bAKIA[0-9A-Z]{16}\b/g,
  },
  {
    id: "slack-token",
    re: /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/g,
  },
  {
    id: "tailnet-cgnat-ip",
    // Block real CGNAT/mesh host IPs while allowing the RFC 6598 CIDR block notation 100.64.0.0/10.
    re: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}(?!\/10\b)\b/g,
  },
];

const PERSONAL_PATH_RE = /(?:\/Users\/|C:\\Users\\)([A-Za-z0-9][A-Za-z0-9._-]*)/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;
const ASSET_EMAIL_EXTS = new Set(["png", "jpg", "jpeg", "svg", "webp", "ico", "icns", "gif"]);

function parseArgs(argv) {
  let root = ".";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root" || arg === "-r") {
      root = argv[++i] ?? ".";
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/check-privacy.mjs [--root <dir>]");
      process.exit(0);
    } else if (!arg.startsWith("-")) {
      root = arg;
    }
  }
  return { root };
}

function walkFiles(dir, out) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (EXCLUDE_DIRS.has(entry.name)) continue;
      walkFiles(path.join(dir, entry.name), out);
    } else if (entry.isFile()) {
      if (SKIP_FILES.has(entry.name)) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (TEXT_EXTENSIONS.has(ext)) {
        out.push(path.join(dir, entry.name));
      }
    }
  }
}

function isAllowedEmailDomain(domain) {
  const lower = domain.toLowerCase();
  return (
    lower === "users.noreply.github.com" ||
    lower === "example.com" ||
    lower === "example.org" ||
    lower === "example.net" ||
    lower === "localhost" ||
    lower.endsWith(".example.com")
  );
}

function scanFile(fullPath, resolvedRoot, violations) {
  const rel = path.relative(resolvedRoot, fullPath).split(path.sep).join("/");
  // Do not self-match pattern definitions in this scanner script.
  if (rel === "scripts/check-privacy.mjs") {
    return;
  }

  const content = fs.readFileSync(fullPath, "utf8");
  const lines = content.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNum = idx + 1;

    for (const rule of RULES) {
      rule.re.lastIndex = 0;
      if (rule.re.test(line)) {
        violations.push(`${rel}:${lineNum} [${rule.id}]`);
      }
    }

    PERSONAL_PATH_RE.lastIndex = 0;
    let m;
    while ((m = PERSONAL_PATH_RE.exec(line)) !== null) {
      const username = (m[1] || "").toLowerCase();
      if (!ALLOWED_PATH_USERS.has(username)) {
        violations.push(`${rel}:${lineNum} [personal-home-path]`);
      }
    }

    EMAIL_RE.lastIndex = 0;
    while ((m = EMAIL_RE.exec(line)) !== null) {
      const domain = m[1] || "";
      const ext = domain.split(".").pop()?.toLowerCase() ?? "";
      if (ASSET_EMAIL_EXTS.has(ext) || /^\dx\./i.test(domain)) {
        continue;
      }
      if (!isAllowedEmailDomain(domain)) {
        violations.push(`${rel}:${lineNum} [non-noreply-email:${domain}]`);
      }
    }
  }
}

function main() {
  const { root } = parseArgs(process.argv.slice(2));
  const resolvedRoot = path.resolve(root);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    console.error(`ERROR: Root directory not found: ${resolvedRoot}`);
    process.exit(2);
  }

  const files = [];
  walkFiles(resolvedRoot, files);
  files.sort((a, b) => a.localeCompare(b));

  const violations = [];
  for (const fullPath of files) {
    scanFile(fullPath, resolvedRoot, violations);
  }

  if (violations.length > 0) {
    console.error(`FAIL: privacy gate detected ${violations.length} violation(s):`);
    for (const v of violations) {
      console.error(`  - ${v}`);
    }
    process.exit(1);
  }

  console.log(`OK: checked ${files.length} file(s) under '${resolvedRoot}', 0 privacy violations.`);
  process.exit(0);
}

main();
