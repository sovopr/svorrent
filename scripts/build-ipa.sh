#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
IOS_DIR="$ROOT_DIR/ios"
OUT_DIR="$ROOT_DIR/dist-ios"
DERIVED_DIR="$OUT_DIR/DerivedData"
STAGE_DIR="$OUT_DIR/ipa-stage"
IPA_PATH="$OUT_DIR/Svorrent.ipa"

mkdir -p "$OUT_DIR"
touch "$OUT_DIR/.metadata_never_index" 2>/dev/null || true
rm -rf "$STAGE_DIR" "$IPA_PATH"

echo "[build-ipa] Generating Xcode project with xcodegen..."
(cd "$IOS_DIR" && xcodegen generate)

APP_VER="${SVORRENT_VERSION:-$(node -p "require('$ROOT_DIR/backend/package.json').version" 2>/dev/null || echo '2.0.1')}"
GIT_SHA="${SVORRENT_GIT_SHA:-$(git -C "$ROOT_DIR" rev-parse --short=7 HEAD 2>/dev/null || echo 'local')}"
COMMIT_EPOCH="$(git -C "$ROOT_DIR" show -s --format=%ct HEAD 2>/dev/null || date +%s)"
BUILD_NUM="${SVORRENT_VERSION_CODE:-$(( COMMIT_EPOCH - 1700000000 ))}"

echo "[build-ipa] Compiling Release arm64 iphoneos app v${APP_VER} (${GIT_SHA}, build ${BUILD_NUM})..."
xcodebuild \
  -project "$IOS_DIR/Svorrent.xcodeproj" \
  -scheme Svorrent \
  -configuration Release \
  -sdk iphoneos \
  -destination "generic/platform=iOS" \
  -derivedDataPath "$DERIVED_DIR" \
  MARKETING_VERSION="$APP_VER" \
  CURRENT_PROJECT_VERSION="$BUILD_NUM" \
  SVORRENT_GIT_SHA="$GIT_SHA" \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGN_IDENTITY="" \
  AD_HOC_CODE_SIGNING_ALLOWED=NO \
  build

APP_PATH="$DERIVED_DIR/Build/Products/Release-iphoneos/Svorrent.app"
if [ ! -d "$APP_PATH" ]; then
  echo "[build-ipa] ERROR: Compiled Svorrent.app not found at $APP_PATH" >&2
  exit 1
fi

echo "[build-ipa] Packaging Payload/Svorrent.app -> $IPA_PATH..."
mkdir -p "$STAGE_DIR/Payload"
cp -R "$APP_PATH" "$STAGE_DIR/Payload/Svorrent.app"
(cd "$STAGE_DIR" && zip -qry "$IPA_PATH" Payload)

LSREGISTER='/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'
if [ -x "$LSREGISTER" ]; then
  "$LSREGISTER" -u "$APP_PATH" >/dev/null 2>&1 || true
  "$LSREGISTER" -u "$STAGE_DIR/Payload/Svorrent.app" >/dev/null 2>&1 || true
fi
rm -rf "$STAGE_DIR" "$DERIVED_DIR"
echo "[build-ipa] Done!"
ls -lh "$IPA_PATH"
shasum -a 256 "$IPA_PATH"
