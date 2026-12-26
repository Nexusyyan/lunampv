#!/usr/bin/env bash
# Sign LunaMPV.app (and bundled Contents/Frameworks/*.dylib) with a fixed local
# self-signed P12 certificate via an ephemeral temporary keychain.
# Falls back cleanly to ad-hoc signing when no local P12 certificate exists.

set -euo pipefail

APP_PATH="${1:-target/release/bundle/macos/LunaMPV.app}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENTITLEMENTS_PATH="${MACOS_CODESIGN_ENTITLEMENTS:-${SCRIPT_DIR}/../src-tauri/Entitlements.plist}"
P12_PATH="${MACOS_CODESIGN_P12:-${HOME}/.config/nexusyyan-codesign/nexusyyan-codesign.p12}"
KC_SERVICE="${MACOS_CODESIGN_KEYCHAIN_SERVICE:-nexusyyan-codesign-p12-pass}"
KC_ACCOUNT="${MACOS_CODESIGN_KEYCHAIN_ACCOUNT:-nexusyyan-codesign}"
SIGN_IDENTITY="${MACOS_CODESIGN_IDENTITY:-Nexusyyan Open Source}"

if [ ! -d "${APP_PATH}" ]; then
  echo "App bundle not found: ${APP_PATH}" >&2
  exit 1
fi

if [ ! -f "${ENTITLEMENTS_PATH}" ]; then
  echo "Entitlements file not found: ${ENTITLEMENTS_PATH}" >&2
  exit 1
fi
plutil -lint "${ENTITLEMENTS_PATH}" >/dev/null

if [ ! -f "${P12_PATH}" ]; then
  echo "Local P12 not found at ${P12_PATH}; falling back to ad-hoc signing."
  for dylib in "${APP_PATH}/Contents/Frameworks/"*.dylib; do
    if [ -f "${dylib}" ]; then
      codesign --force --sign - "${dylib}"
    fi
  done
  codesign --force --entitlements "${ENTITLEMENTS_PATH}" --sign - "${APP_PATH}"
  codesign --verify --deep --strict --verbose=2 "${APP_PATH}"
  exit 0
fi

P12_PASS="$(security find-generic-password -s "${KC_SERVICE}" -a "${KC_ACCOUNT}" -w)"
if [ -z "${P12_PASS}" ]; then
  echo "Failed to read P12 passphrase from login keychain (${KC_SERVICE})." >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
TMP_KC="${TMP_DIR}/lunampv-local-sign.keychain-db"
KC_PASS="$(openssl rand -hex 24)"

EXISTING_KEYCHAINS=()
while IFS= read -r kc; do
  kc="$(printf '%s' "${kc}" | sed -E 's/^[[:space:]]*"?([^"]+)"?[[:space:]]*$/\1/')"
  if [ -n "${kc}" ]; then
    EXISTING_KEYCHAINS+=("${kc}")
  fi
done < <(security list-keychains -d user)

cleanup() {
  if [ "${#EXISTING_KEYCHAINS[@]}" -gt 0 ]; then
    security list-keychains -d user -s "${EXISTING_KEYCHAINS[@]}" >/dev/null 2>&1 || true
  fi
  security delete-keychain "${TMP_KC}" >/dev/null 2>&1 || true
  rm -rf "${TMP_DIR}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

security create-keychain -p "${KC_PASS}" "${TMP_KC}"
security set-keychain-settings -lut 300 "${TMP_KC}"
security unlock-keychain -p "${KC_PASS}" "${TMP_KC}"
security list-keychains -d user -s "${TMP_KC}" "${EXISTING_KEYCHAINS[@]}"

security import "${P12_PATH}" -k "${TMP_KC}" -P "${P12_PASS}" -T /usr/bin/codesign -T /usr/bin/security >/dev/null
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "${KC_PASS}" "${TMP_KC}" >/dev/null

SIGN_HASH="$(security find-identity -p codesigning "${TMP_KC}" \
  | grep -F "${SIGN_IDENTITY}" \
  | head -n 1 \
  | sed -E 's/^[[:space:]]*[0-9]+\)[[:space:]]+([0-9A-Fa-f]{40}).*/\1/')"

if [ -z "${SIGN_HASH}" ] || ! printf '%s' "${SIGN_HASH}" | grep -Eq '^[0-9A-Fa-f]{40}$'; then
  echo "Imported P12 does not contain signing identity: ${SIGN_IDENTITY}" >&2
  security find-identity -p codesigning "${TMP_KC}" >&2 || true
  exit 1
fi

for dylib in "${APP_PATH}/Contents/Frameworks/"*.dylib; do
  if [ -f "${dylib}" ]; then
    codesign --force --timestamp=none --keychain "${TMP_KC}" --sign "${SIGN_HASH}" "${dylib}"
  fi
done

codesign --force --options runtime --timestamp=none \
  --entitlements "${ENTITLEMENTS_PATH}" \
  --keychain "${TMP_KC}" --sign "${SIGN_HASH}" "${APP_PATH}"
codesign --verify --deep --strict --verbose=2 "${APP_PATH}"

ENT_OUT="$(codesign -d --entitlements - --xml "${APP_PATH}" 2>/dev/null || true)"
if ! printf '%s' "${ENT_OUT}" | grep -q 'com.apple.security.cs.disable-library-validation'; then
  echo "Signed app is missing com.apple.security.cs.disable-library-validation entitlement!" >&2
  exit 1
fi

REQ_OUT="$(codesign -d -r - "${APP_PATH}" 2>&1)"
if ! printf '%s' "${REQ_OUT}" | grep -q 'certificate leaf ='; then
  echo "Designated requirement does not bind certificate leaf:" >&2
  printf '%s\n' "${REQ_OUT}" >&2
  exit 1
fi

codesign -dvv "${APP_PATH}" 2>&1 | grep -E '^(Identifier|Authority|TeamIdentifier|Signature|CDHash)=' || true
printf '%s\n' "${REQ_OUT}" | grep 'designated =>' || true
