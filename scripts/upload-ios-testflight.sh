#!/usr/bin/env bash
set -euo pipefail

# Local Xcode iOS/iPadOS signed .ipa build & TestFlight upload script
# Reads signing material from ~/.prism-release/ (never committed to git)
# and uses an ephemeral keychain that is cleanly removed on exit.

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
RELEASE_DIR="${PRISM_RELEASE_DIR:-$HOME/.prism-release}"
BUNDLE_VER="${1:-}"

export PATH="$HOME/.cargo/bin:$PATH"
export HOMEBREW_NO_INTERACTIVE=1
export HOMEBREW_NO_AUTO_UPDATE=1

CERT_P12="${RELEASE_DIR}/iOSDistribution.p12"
CERT_PASS_FILE="${RELEASE_DIR}/iOSDistribution.p12.pass"
PROV_RAW="${RELEASE_DIR}/PrismReview_Companion_AppStore.mobileprovision"
API_KEY_ID="${APPLE_API_KEY:-24P29C3X7H}"
API_ISSUER="${APPLE_API_ISSUER:-ad8278aa-926a-4ba8-975b-f52c0a05d493}"
API_P8="${RELEASE_DIR}/AuthKey_${API_KEY_ID}.p8"

for req in "$CERT_P12" "$CERT_PASS_FILE" "$PROV_RAW" "$API_P8"; do
  if [ ! -f "$req" ]; then
    echo "ERROR: Missing required signing file: $req" >&2
    exit 1
  fi
done

if [ -z "$BUNDLE_VER" ]; then
  echo "ERROR: Pass numeric build version as first argument (e.g. ./scripts/upload-ios-testflight.sh 19)" >&2
  exit 1
fi

TMP_WORK="$(mktemp -d /tmp/prism-ios-release.XXXXXX)"
KEYCHAIN_PATH="${TMP_WORK}/prism-ios.keychain-db"
KEYCHAIN_PASS="$(openssl rand -hex 24)"
WWDR_PATH="${TMP_WORK}/AppleWWDRCAG3.cer"
PROV_PLIST="${TMP_WORK}/profile.plist"
EXPORT_PLIST="${TMP_WORK}/ExportOptions.plist"
EXPORT_DIR="${TMP_WORK}/ipa-export"
ASC_KEYS_DIR="${HOME}/.appstoreconnect/private_keys"
ASC_KEY_DEST="${ASC_KEYS_DIR}/AuthKey_${API_KEY_ID}.p8"
HAD_ASC_KEY="false"
if [ -f "$ASC_KEY_DEST" ]; then
  HAD_ASC_KEY="true"
fi

# Capture original user keychain search list so we always restore it cleanly
ORIG_KEYCHAINS=()
while IFS= read -r kc; do
  kc="$(echo "$kc" | sed -e 's/^[[:space:]]*"//' -e 's/"[[:space:]]*$//')"
  [ -n "$kc" ] && ORIG_KEYCHAINS+=("$kc")
done < <(security list-keychains -d user)

cleanup() {
  if [ "${#ORIG_KEYCHAINS[@]}" -gt 0 ]; then
    security list-keychains -d user -s "${ORIG_KEYCHAINS[@]}" 2>/dev/null || true
  fi
  security delete-keychain "$KEYCHAIN_PATH" 2>/dev/null || true
  if [ "$HAD_ASC_KEY" != "true" ]; then
    rm -f "$ASC_KEY_DEST" 2>/dev/null || true
  fi
  rm -rf "$TMP_WORK" 2>/dev/null || true
}
trap cleanup EXIT

cd "$ROOT_DIR"

echo "==> Xcode & Rust toolchain"
xcodebuild -version
rustc --version

echo "==> Building Companion frontend"
pnpm --filter @prism/shared build
pnpm --filter @prism/companion build

echo "==> Initializing Xcode iOS/iPadOS project, AppIcons & Info.plist"
rm -rf apps/companion/src-tauri/gen/apple
pnpm --filter @prism/companion tauri ios init --ci

APPICON_DIR="$(find apps/companion/src-tauri/gen/apple -type d -name "AppIcon.appiconset" | head -n 1)"
if [ -z "$APPICON_DIR" ]; then
  echo "ERROR: AppIcon.appiconset not found!" >&2
  exit 1
fi
cp -f apps/companion/src-tauri/icons/ios/*.png "$APPICON_DIR/"

PLIST="$(find apps/companion/src-tauri/gen/apple -name "Info.plist" -path "*_iOS/*" | head -n 1)"
if [ -n "$PLIST" ]; then
  /usr/libexec/PlistBuddy -c "Merge apps/companion/src-tauri/Info.ios.plist" "$PLIST" || true
fi

echo "==> Preparing ephemeral Apple Distribution keychain & provisioning profile"
security cms -D -i "$PROV_RAW" > "$PROV_PLIST"
PROFILE_UUID="$(/usr/libexec/PlistBuddy -c 'Print :UUID' "$PROV_PLIST")"
PROFILE_NAME="$(/usr/libexec/PlistBuddy -c 'Print :Name' "$PROV_PLIST")"
TEAM_ID="$(/usr/libexec/PlistBuddy -c 'Print :TeamIdentifier:0' "$PROV_PLIST")"
echo "Using profile: ${PROFILE_NAME} (${PROFILE_UUID}) · Team ${TEAM_ID} · Build #${BUNDLE_VER}"

for PDIR in "${HOME}/Library/MobileDevice/Provisioning Profiles" "${HOME}/Library/Developer/Xcode/UserData/Provisioning Profiles"; do
  mkdir -p "$PDIR"
  cp "$PROV_RAW" "${PDIR}/${PROFILE_UUID}.mobileprovision"
done

CERT_PASS="$(tr -d '\r\n' < "$CERT_PASS_FILE")"
security create-keychain -p "$KEYCHAIN_PASS" "$KEYCHAIN_PATH"
security set-keychain-settings -lut 21600 "$KEYCHAIN_PATH"
security unlock-keychain -p "$KEYCHAIN_PASS" "$KEYCHAIN_PATH"
curl -fsSL "https://www.apple.com/certificateauthority/AppleWWDRCAG3.cer" -o "$WWDR_PATH"
security import "$WWDR_PATH" -k "$KEYCHAIN_PATH" -A >/dev/null
security import "$CERT_P12" -P "$CERT_PASS" -A -t cert -f pkcs12 -k "$KEYCHAIN_PATH" >/dev/null
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KEYCHAIN_PASS" "$KEYCHAIN_PATH" >/dev/null
security list-keychains -d user -s "$KEYCHAIN_PATH" "${ORIG_KEYCHAINS[@]}"
security find-identity -v -p codesigning "$KEYCHAIN_PATH"

PBXPROJ="$(find apps/companion/src-tauri/gen/apple -maxdepth 3 -name "project.pbxproj" | head -n 1)"
PROFILE_NAME="$PROFILE_NAME" TEAM_ID="$TEAM_ID" PBXPROJ="$PBXPROJ" node -e '
  const fs = require("node:fs");
  const p = process.env.PBXPROJ;
  const profileName = process.env.PROFILE_NAME;
  const teamId = process.env.TEAM_ID;
  let txt = fs.readFileSync(p, "utf8");
  txt = txt.replace(/^\s*(CODE_SIGN_STYLE|CODE_SIGN_IDENTITY|"CODE_SIGN_IDENTITY\[sdk=iphoneos\*\]"|PROVISIONING_PROFILE_SPECIFIER|DEVELOPMENT_TEAM)\s*=\s*[^;]+;\n/gm, "");
  const inject = [
    `\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = dev.prismreview.companion;`,
    `\t\t\t\tCODE_SIGN_STYLE = Manual;`,
    `\t\t\t\tCODE_SIGN_IDENTITY = "Apple Distribution";`,
    `\t\t\t\t"CODE_SIGN_IDENTITY[sdk=iphoneos*]" = "Apple Distribution";`,
    `\t\t\t\tDEVELOPMENT_TEAM = ${teamId};`,
    `\t\t\t\tPROVISIONING_PROFILE_SPECIFIER = "${profileName}";`
  ].join("\n");
  txt = txt.replace(/^\s*PRODUCT_BUNDLE_IDENTIFIER\s*=\s*"?dev\.prismreview\.companion"?;/gm, inject);
  fs.writeFileSync(p, txt, "utf8");
'

echo "==> Building signed ARM64 .xcarchive (Build #${BUNDLE_VER})"
env -u APPLE_API_KEY -u APPLE_API_ISSUER -u APPLE_API_PRIVATE_KEY \
  pnpm --filter @prism/companion tauri ios build \
  --target aarch64 \
  --archive-only \
  -c "{\"bundle\":{\"iOS\":{\"bundleVersion\":\"${BUNDLE_VER}\"}}}" \
  --ci

ARCHIVE_PATH="$(find apps/companion/src-tauri/gen/apple/build -maxdepth 2 -name "*.xcarchive" | head -n 1)"
if [ -z "$ARCHIVE_PATH" ]; then
  echo "ERROR: .xcarchive was not produced!" >&2
  exit 1
fi

cat > "$EXPORT_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key>
  <string>app-store-connect</string>
  <key>signingStyle</key>
  <string>manual</string>
  <key>teamID</key>
  <string>${TEAM_ID}</string>
  <key>signingCertificate</key>
  <string>Apple Distribution</string>
  <key>provisioningProfiles</key>
  <dict>
    <key>dev.prismreview.companion</key>
    <string>${PROFILE_NAME}</string>
  </dict>
  <key>stripSwiftSymbols</key>
  <true/>
  <key>uploadSymbols</key>
  <true/>
</dict>
</plist>
EOF

echo "==> Exporting signed App Store .ipa"
xcodebuild -exportArchive \
  -archivePath "$ARCHIVE_PATH" \
  -exportOptionsPlist "$EXPORT_PLIST" \
  -exportPath "$EXPORT_DIR"

IPA_PATH="$(find "$EXPORT_DIR" -name "*.ipa" | head -n 1)"
if [ -z "$IPA_PATH" ]; then
  echo "ERROR: Exported .ipa not found!" >&2
  exit 1
fi
ls -lh "$IPA_PATH"

echo "==> Uploading Build #${BUNDLE_VER} to Apple TestFlight"
mkdir -p "$ASC_KEYS_DIR"
cp "$API_P8" "$ASC_KEY_DEST"
chmod 600 "$ASC_KEY_DEST"
xcrun altool --upload-app \
  --type ios \
  --file "$IPA_PATH" \
  --apiKey "$API_KEY_ID" \
  --apiIssuer "$API_ISSUER"

echo "==> SUCCESS: Uploaded PrismReview Companion Build #${BUNDLE_VER} to TestFlight!"
