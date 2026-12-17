#!/usr/bin/env bash
set -euo pipefail

APP_PATH="${1:?missing app path}"
if [[ "$APP_PATH" != *.app ]] || [[ ! -d "$APP_PATH" ]]; then
    echo 'Invalid macOS app bundle path' >&2
    exit 1
fi

sleep 0.6
osascript -e 'tell application id "com.sovopr.svorrent" to quit' >/dev/null 2>&1 || true
for _ in 1 2 3 4 5 6 7 8 9 10; do
    pgrep -x Svorrent >/dev/null 2>&1 || break
    sleep 0.25
done
if pgrep -x Svorrent >/dev/null 2>&1; then
    pkill -TERM -x Svorrent >/dev/null 2>&1 || true
    sleep 0.5
    pkill -KILL -x Svorrent >/dev/null 2>&1 || true
fi
lsof -ti :3001 | xargs kill -9 2>/dev/null || true
sleep 0.3
open -g "$APP_PATH" || open "$APP_PATH"
