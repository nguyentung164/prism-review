#!/usr/bin/env bash
set -euo pipefail

# Signs bundled Mach-O executables (Node 22 runtime + native .node/.dylib addons)
# inside apps/desktop/src-tauri/resources/engine before Tauri bundles & signs the .app,
# ensuring Apple Notarization passes under macOS Hardened Runtime.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENGINE_RES="${REPO_ROOT}/apps/desktop/src-tauri/resources/engine"
NODE_ENTITLEMENTS="${REPO_ROOT}/apps/desktop/src-tauri/entitlements.node.plist"
IDENTITY="${APPLE_SIGNING_IDENTITY:-}"

if [[ -z "${IDENTITY}" ]]; then
  echo "[sign-bundled-binaries] APPLE_SIGNING_IDENTITY is not set; skipping Developer ID pre-signing."
  exit 0
fi

if [[ ! -d "${ENGINE_RES}" ]]; then
  echo "[sign-bundled-binaries] Missing staged engine directory: ${ENGINE_RES}" >&2
  exit 1
fi

echo "[sign-bundled-binaries] Signing bundled Mach-O binaries with identity: ${IDENTITY}"

# 1. Sign all native .node / .dylib libraries inside node_modules
while IFS= read -r -d '' bin_file; do
  echo "  -> signing addon: ${bin_file#"${REPO_ROOT}/"}"
  codesign --force --options runtime --timestamp --sign "${IDENTITY}" "${bin_file}"
done < <(find "${ENGINE_RES}/node_modules" -type f \( -name '*.node' -o -name '*.dylib' \) -print0 2>/dev/null)

# 2. Sign bundled Node 22 binary with V8 JIT + library-validation entitlements
if [[ -f "${ENGINE_RES}/bin/node" ]]; then
  echo "  -> signing node runtime: ${ENGINE_RES#"${REPO_ROOT}/"}/bin/node"
  codesign --force --options runtime --timestamp \
    --entitlements "${NODE_ENTITLEMENTS}" \
    --sign "${IDENTITY}" \
    "${ENGINE_RES}/bin/node"
fi

echo "[sign-bundled-binaries] Complete."
