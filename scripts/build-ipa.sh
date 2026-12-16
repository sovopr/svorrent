#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
IOS_DIR="$ROOT_DIR/ios"
OUT_DIR="$ROOT_DIR/dist-ios"
DERIVED_DIR="$OUT_DIR/DerivedData"
STAGE_DIR="$OUT_DIR/ipa-stage"
IPA_PATH="$OUT_DIR/Svorrent.ipa"

mkdir -p "$OUT_DIR"
rm -rf "$STAGE_DIR" "$IPA_PATH"

echo "[build-ipa] Generating Xcode project with xcodegen..."
(cd "$IOS_DIR" && xcodegen generate)

echo "[build-ipa] Compiling Release arm64 iphoneos app (unsigned for SideStore/AltStore/Sideloadly)..."
xcodebuild \
  -project "$IOS_DIR/Svorrent.xcodeproj" \
  -scheme Svorrent \
  -configuration Release \
  -sdk iphoneos \
  -destination "generic/platform=iOS" \
  -derivedDataPath "$DERIVED_DIR" \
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

rm -rf "$STAGE_DIR"
echo "[build-ipa] Done!"
ls -lh "$IPA_PATH"
shasum -a 256 "$IPA_PATH"
