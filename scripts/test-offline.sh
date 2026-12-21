#!/usr/bin/env bash
set -euo pipefail
# Synthetic environments only; no credentials, real capture, services or remote transfer.
repo_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
bun_binary="$(command -v bun)"
# macOS keeps /tmp as a link to /private/tmp; the guards need the real directory.
tmp_base=/tmp
if [ "$(uname -s)" = Darwin ]; then tmp_base=/private/tmp; fi
test_root="$(mktemp -d "$tmp_base/recording-offline-XXXXXX")"
trap 'rm -rf -- "$test_root"' EXIT
mkdir -p "$test_root"/{home,config,state,data,runtime,cache,tmp,bin}
qa_nonce="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
printf '%s' "$qa_nonce" > "$test_root/.falatrace-qa"
chmod 600 "$test_root/.falatrace-qa"
for blocked_command in ssh sshfs systemctl systemd-run gdbus pactl pw-dump obs obs-cli notify-send flatpak gpu-screen-recorder wf-recorder aws rclone; do
  printf '#!/bin/sh\nexit 97\n' > "$test_root/bin/$blocked_command"
  chmod 755 "$test_root/bin/$blocked_command"
done
qa_path="$test_root/bin:$(dirname "$bun_binary"):/usr/bin:/bin"
if [ "$(uname -s)" = Darwin ]; then
  # The macOS capture, service and desktop commands live in /usr/bin and /bin, so they get stubs too.
  for blocked_command in launchctl open osascript pbcopy pbpaste afplay say security tccutil falatrace-helper; do
    printf '#!/bin/sh\nexit 97\n' > "$test_root/bin/$blocked_command"
    chmod 755 "$test_root/bin/$blocked_command"
  done
  # Bun usually sits beside every other Homebrew tool: expose only the ones the tests use.
  for allowed_command in bun ffmpeg ffprobe; do
    allowed_path="$(command -v "$allowed_command" || true)"
    if [ -n "$allowed_path" ]; then ln -s "$allowed_path" "$test_root/bin/$allowed_command"; fi
  done
  qa_path="$test_root/bin:/usr/bin:/bin"
fi
cat > "$test_root/bin/rsync" <<'PY'
#!/usr/bin/python3
import os,sys
from pathlib import Path
for value in sys.argv[1:]:
    if value.startswith('-'): continue
    if ':' in value or not Path(value).resolve().is_relative_to(Path('/tmp').resolve()):
        sys.exit('blocked nonlocal rsync')
os.execv('/usr/bin/rsync',['rsync',*sys.argv[1:]])
PY
chmod 755 "$test_root/bin/rsync"
cd "$repo_dir"
qa_test_args=("$@")
if [ ${#qa_test_args[@]} -eq 0 ]; then qa_test_args=("$repo_dir"); fi
# General regression fixtures have no live detector; explicit pause override only in this test shell.
# Admission tests inject their own policies/activity and still exercise pause/recovery.
# The suite describes the Linux product on every host; what is specific to macOS asks for it by name.
env -i FALATRACE_QA_ISOLATED=1 FALATRACE_QA_PLATFORM=linux FALATRACE_QA_ROOT="$test_root" FALATRACE_QA_NONCE="$qa_nonce" FALATRACE_HEAVY_PAUSE=off HOME="$test_root/home" XDG_CONFIG_HOME="$test_root/config" XDG_STATE_HOME="$test_root/state" XDG_DATA_HOME="$test_root/data" XDG_RUNTIME_DIR="$test_root/runtime" XDG_CACHE_HOME="$test_root/cache" TMPDIR="$test_root/tmp" PATH="$qa_path" /usr/bin/python3 -I "$repo_dir/scripts/qa-run.py" "$bun_binary" test --preload "$repo_dir/scripts/offline-network.ts" "${qa_test_args[@]}"
