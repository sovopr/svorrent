#!/usr/bin/env bash
set -euo pipefail

DMG="${1:?missing DMG}"
DIGEST="${2:?missing digest}"
VERSION="${3:?missing version}"
TARGET="${4:?missing installed app path}"

if [[ ! "$DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
   [[ "$TARGET" != /Applications/Svorrent.app ]]; then
    echo 'Invalid macOS update parameters' >&2
    exit 1
fi

LSREGISTER='/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'
MOUNT="$(mktemp -d "${TMPDIR:-/tmp}/svorrent-update-mount.XXXXXX")"
STAGE="$(mktemp -d /Applications/.Svorrent-update.XXXXXX)"
# Resolve physical paths (/private/var, /private/tmp) so lsregister -u matches exact DB entries
MOUNT="$(cd "$MOUNT" && pwd -P)"
STAGE="$(cd "$STAGE" && pwd -P)"
# Keep staging and backup directories WITHOUT a .app extension so macOS LaunchServices
# and Spotlight never register temporary copies as duplicate Svorrent apps.
STAGED_BUNDLE="${STAGE}/Svorrent-new.staging"
BACKUP="${STAGE}/Svorrent-old.backup"
touch "$STAGE/.metadata_never_index" 2>/dev/null || true
MOUNTED=0
SWAPPED=0

unregister_app_path() {
    local app_path="${1:-}"
    if [ -n "$app_path" ] && [ -x "$LSREGISTER" ]; then
        "$LSREGISTER" -u "$app_path" >/dev/null 2>&1 || true
    fi
}

cleanup() {
    result=$?
    trap - EXIT
    if [ "$result" -ne 0 ]; then
        osascript -e 'tell application id "com.sovopr.svorrent" to quit' >/dev/null 2>&1 || true
        if [ "$SWAPPED" -eq 1 ]; then
            echo 'Update failed; restoring previous Svorrent.app' >&2
            rm -rf "$TARGET"
            if ! mv "$BACKUP" "$TARGET"; then
                echo "Could not restore app automatically; backup is at $BACKUP" >&2
                exit "$result"
            fi
        fi
    fi
    if [ "$MOUNTED" -eq 1 ]; then
        unregister_app_path "$MOUNT/Svorrent.app"
        hdiutil detach -quiet "$MOUNT" || hdiutil detach -force -quiet "$MOUNT" || true
    fi
    unregister_app_path "$STAGE/Svorrent.app"
    unregister_app_path "$STAGE/Svorrent-old.app"
    rm -rf "$MOUNT" "$STAGE"
    if [ "$result" -eq 0 ]; then
        # Clean up downloaded DMG and ensure LaunchServices points cleanly to the single installed app
        rm -f "$DMG" 2>/dev/null || true
        if [ -x "$LSREGISTER" ]; then
            "$LSREGISTER" -f "$TARGET" >/dev/null 2>&1 || true
        fi
    else
        sleep 1
        open "$TARGET" || true
    fi
    exit "$result"
}
trap cleanup EXIT

actual="$(shasum -a 256 "$DMG" | awk '{print $1}')"
if [ "sha256:${actual}" != "$DIGEST" ]; then
    echo 'Downloaded DMG checksum does not match GitHub asset digest' >&2
    exit 1
fi
hdiutil verify "$DMG" >/dev/null
hdiutil attach -quiet -nobrowse -noautoopen -readonly -mountpoint "$MOUNT" "$DMG"
MOUNTED=1
SOURCE="$MOUNT/Svorrent.app"
test -d "$SOURCE"
test -f "$SOURCE/Contents/Resources/app/backend/package.json"
codesign --verify --deep --strict "$SOURCE"
ditto "$SOURCE" "$STAGED_BUNDLE"
xattr -cr "$STAGED_BUNDLE" 2>/dev/null || true
codesign --verify --deep --strict "$STAGED_BUNDLE"

# Detach the mounted DMG immediately after staging so Spotlight/LaunchServices do not linger on it
unregister_app_path "$SOURCE"
hdiutil detach -quiet "$MOUNT" || hdiutil detach -force -quiet "$MOUNT" || true
MOUNTED=0

# The launcher owns the old backend. Wait for both to exit before replacement.
osascript -e 'tell application id "com.sovopr.svorrent" to quit' >/dev/null 2>&1 || true
for _ in $(seq 1 40); do
    if ! lsof -nP -iTCP:3001 -sTCP:LISTEN >/dev/null 2>&1 &&
       ! pgrep -x Svorrent >/dev/null 2>&1; then
        break
    fi
    sleep 0.5
done
if pgrep -x Svorrent >/dev/null 2>&1; then
    pkill -TERM -x Svorrent >/dev/null 2>&1 || true
    sleep 1
    pkill -KILL -x Svorrent >/dev/null 2>&1 || true
fi
if lsof -nP -iTCP:3001 -sTCP:LISTEN >/dev/null 2>&1; then
    echo 'Backend process still listening on port 3001; attempting force termination...' >&2
    lsof -ti :3001 | xargs kill -9 2>/dev/null || true
    sleep 1
fi
if lsof -nP -iTCP:3001 -sTCP:LISTEN >/dev/null 2>&1; then
    echo 'Old Svorrent backend did not stop; leaving installation untouched' >&2
    exit 1
fi

mv "$TARGET" "$BACKUP"
SWAPPED=1
mv "$STAGED_BUNDLE" "$TARGET"
if [ -x "$LSREGISTER" ]; then
    "$LSREGISTER" -f "$TARGET" >/dev/null 2>&1 || true
fi
sleep 1
open "$TARGET"
for _ in $(seq 1 40); do
    if curl -fsS --max-time 2 http://localhost:3001/api/updater/status 2>/dev/null |
       grep -Fq "\"currentVersion\":\"${VERSION}\""; then
        echo "Svorrent v${VERSION} installed and running"
        rm -rf "$BACKUP"
        SWAPPED=0
        exit 0
    fi
    sleep 0.5
done
echo 'New Svorrent backend did not start with expected version' >&2
exit 1
