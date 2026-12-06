#!/usr/bin/env bash
# Automates combining Apple Developer ID .cer + local private key into .p12,
# importing into macOS login Keychain, and uploading all 9 GitHub Actions secrets
# for signed & notarized PrismReview macOS releases.
#
# Usage:
#   bash scripts/setup-release-secrets.sh \
#     --cer ~/Downloads/developerID_application.cer \
#     --p8 ~/Downloads/AuthKey_XXXXXXXXXX.p8 \
#     --key-id XXXXXXXXXX \
#     --issuer-id 00000000-0000-0000-0000-000000000000 \
#     [--repo nguyentung164/prism-review]

set -euo pipefail

REPO="nguyentung164/prism-review"
CER_PATH=""
P8_PATH=""
API_KEY_ID=""
API_ISSUER_ID=""
KEY_PATH="${HOME}/.prism-release/DeveloperID.key"
TAURI_KEY_PATH="${HOME}/.tauri/prismreview.key"
TAURI_PUB_PATH="${HOME}/.tauri/prismreview.key.pub"
TAURI_PASS_PATH="${HOME}/.tauri/prismreview.key.pass"

while [ $# -gt 0 ]; do
  case "$1" in
    --cer) CER_PATH="$2"; shift 2 ;;
    --p8) P8_PATH="$2"; shift 2 ;;
    --key-id) API_KEY_ID="$2"; shift 2 ;;
    --issuer-id) API_ISSUER_ID="$2"; shift 2 ;;
    --repo) REPO="$2"; shift 2 ;;
    --key) KEY_PATH="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,15p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

for req_var in CER_PATH P8_PATH API_KEY_ID API_ISSUER_ID; do
  if [ -z "${!req_var}" ]; then
    echo "ERROR: Missing required option for $req_var. Run with --help for usage." >&2
    exit 1
  fi
done

for f in "$CER_PATH" "$P8_PATH" "$KEY_PATH" "$TAURI_KEY_PATH" "$TAURI_PUB_PATH" "$TAURI_PASS_PATH"; do
  if [ ! -f "$f" ]; then
    echo "ERROR: Required file not found: $f" >&2
    exit 1
  fi
done

if ! gh repo view "$REPO" >/dev/null 2>&1; then
  echo "ERROR: Active gh account cannot access $REPO." >&2
  echo "Run: gh auth login (for account nguyentung164), then gh auth switch -u nguyentung164" >&2
  exit 1
fi

WORK_DIR="${HOME}/.prism-release"
mkdir -p "$WORK_DIR"
chmod 700 "$WORK_DIR"

CERT_PEM="${WORK_DIR}/DeveloperIDApplication.pem"
P12_PATH="${WORK_DIR}/DeveloperIDApplication.p12"
P12_PASS_PATH="${WORK_DIR}/DeveloperIDApplication.p12.pass"

echo "[setup-release-secrets] Converting Apple .cer to PEM..."
if grep -q "BEGIN CERTIFICATE" "$CER_PATH" 2>/dev/null; then
  cp "$CER_PATH" "$CERT_PEM"
else
  /usr/bin/openssl x509 -inform DER -in "$CER_PATH" -out "$CERT_PEM"
fi
chmod 600 "$CERT_PEM"

# Extract exact signing identity CN from certificate subject
SIGNING_IDENTITY="$(/usr/bin/openssl x509 -in "$CERT_PEM" -noout -subject -nameopt compat | sed -n 's/.*CN=\([^/]*\).*/\1/p')"
if [ -z "$SIGNING_IDENTITY" ]; then
  SIGNING_IDENTITY="$(/usr/bin/openssl x509 -in "$CERT_PEM" -noout -subject | sed -n 's/.*CN=\([^,/]*\).*/\1/p')"
fi
if [ -z "$SIGNING_IDENTITY" ]; then
  echo "ERROR: Could not extract CN (signing identity) from $CER_PATH" >&2
  exit 1
fi
echo "[setup-release-secrets] Detected signing identity: $SIGNING_IDENTITY"

# Generate strong random password for .p12 export
P12_PASS="$(/usr/bin/openssl rand -base64 32 | tr -d '/+=' | head -c 32)"
printf '%s' "$P12_PASS" > "$P12_PASS_PATH"
chmod 600 "$P12_PASS_PATH"

echo "[setup-release-secrets] Creating PKCS#12 bundle ($P12_PATH)..."
/usr/bin/openssl pkcs12 -export \
  -inkey "$KEY_PATH" \
  -in "$CERT_PEM" \
  -out "$P12_PATH" \
  -passout "pass:${P12_PASS}"
chmod 600 "$P12_PATH"

echo "[setup-release-secrets] Importing Developer ID certificate into login Keychain (for local signed builds)..."
security import "$P12_PATH" -k "${HOME}/Library/Keychains/login.keychain-db" -P "$P12_PASS" -T /usr/bin/codesign -T /usr/bin/security >/dev/null || true

echo "[setup-release-secrets] Uploading 9 GitHub Actions secrets to $REPO..."
base64 -i "$P12_PATH" | tr -d '\n' | gh secret set APPLE_CERTIFICATE -R "$REPO"
printf '%s' "$P12_PASS" | gh secret set APPLE_CERTIFICATE_PASSWORD -R "$REPO"
printf '%s' "$SIGNING_IDENTITY" | gh secret set APPLE_SIGNING_IDENTITY -R "$REPO"
printf '%s' "$API_ISSUER_ID" | gh secret set APPLE_API_ISSUER -R "$REPO"
printf '%s' "$API_KEY_ID" | gh secret set APPLE_API_KEY -R "$REPO"
gh secret set APPLE_API_PRIVATE_KEY -R "$REPO" < "$P8_PATH"
gh secret set TAURI_SIGNING_PRIVATE_KEY -R "$REPO" < "$TAURI_KEY_PATH"
gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD -R "$REPO" < "$TAURI_PASS_PATH"
gh secret set TAURI_UPDATER_PUBKEY -R "$REPO" < "$TAURI_PUB_PATH"

echo "[setup-release-secrets] Done! Current secrets on $REPO:"
gh secret list -R "$REPO"
echo ""
echo "[setup-release-secrets] Local Keychain code-signing identities:"
security find-identity -v -p codesigning | grep -E "Developer ID Application|valid identities" || true
