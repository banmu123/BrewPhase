#!/usr/bin/env bash
#
# 对外分发的 macOS 打包入口：签名 → app 公证 → staple → DMG 签名 → DMG 公证 → staple。
# 缺少公证凭据时直接失败，避免静默产出未公证包。
#
# 使用：
#   APPLE_KEYCHAIN_PROFILE=BrewPingNotary pnpm dist:mac
#
set -euo pipefail

cd "$(dirname "$0")/.."

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "error: dist:mac only supports macOS" >&2
  exit 1
fi

: "${APPLE_KEYCHAIN_PROFILE:?APPLE_KEYCHAIN_PROFILE is required, e.g. BrewPingNotary}"

IDENTITY_LINE="$(security find-identity -v -p codesigning | grep '"Developer ID Application:' | head -1 || true)"
if [[ -z "$IDENTITY_LINE" ]]; then
  echo "error: no Developer ID Application identity found in the keychain" >&2
  exit 1
fi
IDENTITY="$(printf '%s\n' "$IDENTITY_LINE" | sed -E 's/.*"(Developer ID Application: .*)"/\1/')"
CSC_NAME="${IDENTITY#Developer ID Application: }"

VERSION="$(node -p "require('./package.json').version")"
APP="release/mac-arm64/BrewPhase.app"
DMG="release/BrewPhase-${VERSION}-mac-arm64.dmg"
ZIP="release/BrewPhase-${VERSION}-mac-arm64.zip"
PROFILE="$APPLE_KEYCHAIN_PROFILE"

echo "==> Building BrewPhase ${VERSION} (macOS arm64)"
pnpm typecheck
pnpm mcp:build
pnpm build

echo "==> Signing and notarizing app: ${IDENTITY}"
APPLE_KEYCHAIN_PROFILE="$PROFILE" \
  CSC_NAME="$CSC_NAME" \
  CSC_IDENTITY_AUTO_DISCOVERY=true \
  pnpm exec electron-builder --mac --arm64 --publish never -c.mac.notarize=true
pnpm verify:mcp-runtime

echo "==> Verifying app ticket"
codesign --verify --deep --strict --verbose=2 "$APP"
xcrun stapler validate "$APP"
spctl --assess --type execute --verbose=4 "$APP"

echo "==> Signing DMG"
codesign --force --timestamp --sign "$IDENTITY" "$DMG"
codesign --verify --verbose=2 "$DMG"

echo "==> Notarizing DMG"
SUBMIT_JSON="$(xcrun notarytool submit "$DMG" --keychain-profile "$PROFILE" --wait --output-format json)"
printf '%s\n' "$SUBMIT_JSON"
printf '%s' "$SUBMIT_JSON" | node -e '
let s = ""
process.stdin.on("data", (d) => (s += d))
process.stdin.on("end", () => {
  const result = JSON.parse(s)
  console.log(`notarytool: ${result.status} (${result.id})`)
  if (result.status !== "Accepted") process.exit(1)
})
'

echo "==> Stapling DMG"
xcrun stapler staple "$DMG"
xcrun stapler validate "$DMG"
spctl --assess --type open --context context:primary-signature --verbose=4 "$DMG"

echo "==> Rebuilding DMG blockmap for the stapled DMG"
node scripts/rebuild-dmg-blockmap.mjs "$VERSION"

echo "==> Updating latest-mac.yml for the stapled DMG"
node scripts/update-latest-mac-metadata.mjs "$VERSION"

echo "==> Generating SHA-256"
shasum -a 256 "$DMG" > "${DMG}.sha256"
shasum -a 256 "$ZIP" > "${ZIP}.sha256"
shasum -a 256 -c "${DMG}.sha256" "${ZIP}.sha256"

echo "==> Done"
ls -lh "$DMG" "$ZIP" "$DMG.sha256" "$ZIP.sha256" release/latest-mac.yml
