#!/usr/bin/env bash
# Disposable runtime container only, with Xvfb and no shared desktop session.
set -euo pipefail
test -e /.dockerenv || test -e /run/.containerenv
test "$(falatrace --version)" = "FalaTrace $1"
test -x /usr/bin/falatrace-studio
test -s /usr/share/applications/recording-studio.desktop
test -s /usr/share/licenses/falatrace/Bun.txt || grep -q "Bun 1.4.5" /usr/share/doc/falatrace/copyright
for command in ffprobe ss pactl pw-dump systemd-run; do command -v "$command"; done
ffmpeg -hide_banner -devices 2>&1 | grep -E '^ D.* pulse '
ffmpeg -hide_banner -encoders 2>&1 | grep ' flac '
HOME=$(mktemp -d)
export HOME DISPLAY=:93 LIBGL_ALWAYS_SOFTWARE=1 LC_ALL=C.UTF-8
export XDG_RUNTIME_DIR=$HOME/run RECORDING_DESKTOP_SNAPSHOT=$HOME/studio.png RECORDING_DESKTOP_SNAPSHOT_MS=4500
mkdir -m700 "$XDG_RUNTIME_DIR"
Xvfb "$DISPLAY" -screen 0 1440x960x24 -nolisten tcp &
server=$!
trap 'kill "$server" 2>/dev/null || true; rm -rf "$HOME"' EXIT
sleep 1
timeout 25 recording-studio 2>"$HOME/qt.log" || test "$?" = 5 || { head -c 2000 "$HOME/qt.log"; exit 1; }
if grep -Eq "Error decoding|failed to load|is not installed|ReferenceError|TypeError" "$HOME/qt.log"; then
  head -c 2000 "$HOME/qt.log"
  exit 1
fi
# Exit 5 is expected with no media in the library. Verify the actual Qt window and CLI bridge.
test -s "$HOME/studio.png"
cat "$HOME/studio.png.json"
grep -Eq '"backendAvailable": *true' "$HOME/studio.png.json"
grep -Eq '"snapshot": *true' "$HOME/studio.png.json"
